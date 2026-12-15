import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { decryptPrivateValue, encryptPrivateValue } from './pan-crypto.js';
import { schema, workflowRecords } from './schema.js';

export type WorkflowEntityType =
  | 'PT_RETURN'
  | 'PT_STATEMENT'
  | 'HR_PT_SUBMISSION'
  | 'EMPLOYEE_BANK'
  | 'CERTIFICATE'
  | 'CHALLAN'
  | 'PAYMENT_EXCEPTION'
  | 'DEMAND'
  | 'SCRUTINY_CASE'
  | 'REFUND_CLAIM'
  | 'APPEAL'
  | 'DEFAULTER'
  | 'VAULT_DOCUMENT'
  | 'NOTIFICATION'
  | 'TEMPLATE'
  | 'WORKFLOW_SLA'
  | 'HELPDESK_TICKET';

export interface WorkflowRecord {
  id: string;
  unitId?: string;
  jurisdictionId?: string;
  status?: string;
}

function transformPrivateFields(
  value: unknown,
  transform: (field: string) => string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => transformPrivateFields(item, transform));
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      typeof item === 'string' && key.toLowerCase() === 'pan'
        ? transform(item)
        : transformPrivateFields(item, transform),
    ]),
  );
}

function protectPayload<T extends WorkflowRecord>(payload: T): T {
  return transformPrivateFields(payload, (value) =>
    value.startsWith('enc:v1:') ? value : encryptPrivateValue(value),
  ) as T;
}

function exposePayload<T extends WorkflowRecord>(payload: T): T {
  return transformPrivateFields(payload, (value) =>
    value.startsWith('enc:v1:') ? decryptPrivateValue(value) : value,
  ) as T;
}

@Injectable()
export class WorkflowPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async list<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
  ): Promise<T[]> {
    const rows = await this.database
      .select({ payload: workflowRecords.payload })
      .from(workflowRecords)
      .where(eq(workflowRecords.entityType, entityType))
      .orderBy(desc(workflowRecords.updatedAt), desc(workflowRecords.recordId));
    return rows.map(({ payload }) =>
      exposePayload(payload as T),
    );
  }

  async find<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    id: string,
  ): Promise<T> {
    const [row] = await this.database
      .select({ payload: workflowRecords.payload })
      .from(workflowRecords)
      .where(
        and(
          eq(workflowRecords.entityType, entityType),
          eq(workflowRecords.recordId, id),
        ),
      )
      .limit(1);
    if (!row) {
      throw new NotFoundException(`${entityType} record not found.`);
    }
    return exposePayload(row.payload as T);
  }

  async insert<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    record: T,
  ): Promise<T> {
    const payload = protectPayload(record);
    const [inserted] = await this.database
      .insert(workflowRecords)
      .values({
        entityType,
        recordId: record.id,
        unitId: record.unitId ?? null,
        jurisdictionId: record.jurisdictionId ?? null,
        status: record.status ?? null,
        payload,
        updatedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [workflowRecords.entityType, workflowRecords.recordId],
      })
      .returning({ recordId: workflowRecords.recordId });
    if (!inserted) {
      throw new ConflictException(
        `${entityType} record ${record.id} already exists.`,
      );
    }
    return record;
  }

  async save<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    record: T,
  ): Promise<T> {
    const payload = protectPayload(record);
    const [updated] = await this.database
      .update(workflowRecords)
      .set({
        unitId: record.unitId ?? null,
        jurisdictionId: record.jurisdictionId ?? null,
        status: record.status ?? null,
        payload,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workflowRecords.entityType, entityType),
          eq(workflowRecords.recordId, record.id),
        ),
      )
      .returning({ recordId: workflowRecords.recordId });
    if (!updated) {
      throw new NotFoundException(`${entityType} record not found.`);
    }
    return record;
  }

  async upsert<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    record: T,
  ): Promise<T> {
    const payload = protectPayload(record);
    const now = new Date();
    await this.database
      .insert(workflowRecords)
      .values({
        entityType,
        recordId: record.id,
        unitId: record.unitId ?? null,
        jurisdictionId: record.jurisdictionId ?? null,
        status: record.status ?? null,
        payload,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [workflowRecords.entityType, workflowRecords.recordId],
        set: {
          unitId: record.unitId ?? null,
          jurisdictionId: record.jurisdictionId ?? null,
          status: record.status ?? null,
          payload,
          updatedAt: now,
        },
      });
    return record;
  }

  async update<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    id: string,
    mutate: (record: T) => void,
  ): Promise<T> {
    return this.database.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(workflowRecords)
        .where(
          and(
            eq(workflowRecords.entityType, entityType),
            eq(workflowRecords.recordId, id),
          ),
        )
        .for('update')
        .limit(1);
      if (!row) {
        throw new NotFoundException(`${entityType} record not found.`);
      }
      const record = exposePayload(row.payload as T);
      mutate(record);
      const payload = protectPayload(record);
      await tx
        .update(workflowRecords)
        .set({
          unitId: record.unitId ?? null,
          jurisdictionId: record.jurisdictionId ?? null,
          status: record.status ?? null,
          payload,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workflowRecords.entityType, entityType),
            eq(workflowRecords.recordId, id),
          ),
        );
      return record;
    });
  }

  async delete(entityType: WorkflowEntityType, id: string): Promise<boolean> {
    const deleted = await this.database
      .delete(workflowRecords)
      .where(
        and(
          eq(workflowRecords.entityType, entityType),
          eq(workflowRecords.recordId, id),
        ),
      )
      .returning({ recordId: workflowRecords.recordId });
    return deleted.length > 0;
  }
}
