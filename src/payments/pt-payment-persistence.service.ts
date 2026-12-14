import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { randomUUID } from 'node:crypto';
import type {
  PtEmployeePaymentRecord,
  PtStatementLineRecord,
  PtStatementRecord,
} from '../common/types.js';
import { StorageService } from '../common/storage.service.js';
import {
  ptPayments,
  ptReceiptSequences,
  ptStatementLines,
  schema,
  workflowRecords,
} from '../database/schema.js';
import type { PtPaymentMode, PtPaymentOutcome } from './pt-payment-gateway.js';

export interface PtPaymentReceiptData {
  payment: PtEmployeePaymentRecord;
  statement: PtStatementRecord;
  employees: PtStatementLineRecord[];
  unitAddress?: string;
}

function receiptNumber(unitId: string, sequence: number) {
  const unitKey = unitId.replace(/[^a-z0-9]/gi, '').toUpperCase();
  return `RCPT-${unitKey}-${String(sequence).padStart(6, '0')}`;
}

function toPaymentRecord(
  row: typeof ptPayments.$inferSelect,
): PtEmployeePaymentRecord {
  return {
    id: row.id,
    unitId: row.unitId,
    statementId: row.statementId,
    amount: row.amount,
    employeeCount: row.employeeCount,
    paymentMode: row.paymentMode as PtPaymentMode,
    status: row.status as PtEmployeePaymentRecord['status'],
    idempotencyKey: row.idempotencyKey,
    transactionId: row.transactionId,
    ...(row.receiptNumber ? { receiptNumber: row.receiptNumber } : {}),
    createdAt: row.createdAt.toISOString(),
    ...(row.confirmedAt
      ? { confirmedAt: row.confirmedAt.toISOString() }
      : {}),
  };
}

function toLineRecord(
  row: typeof ptStatementLines.$inferSelect,
): PtStatementLineRecord {
  return {
    id: row.id,
    unitId: row.unitId,
    statementId: row.statementId,
    lineNumber: row.lineNumber,
    employeeName: row.employeeName,
    ptAmount: row.ptAmount,
    status: row.status as PtStatementLineRecord['status'],
    ...(row.paymentId ? { paymentId: row.paymentId } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class PtPaymentPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
    private readonly storage: StorageService,
  ) {}

  async saveStatement(
    statement: PtStatementRecord,
    employees: Array<{ name: string; pt: number }>,
  ): Promise<void> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      this.storage.db.ptStatements.unshift(statement);
      this.storage.db.ptStatementLines.unshift(
        ...employees.map((employee, index) => ({
          id: randomUUID(),
          unitId: statement.unitId,
          statementId: statement.id,
          lineNumber: index + 1,
          employeeName: employee.name,
          ptAmount: employee.pt,
          status: 'UNPAID' as const,
          createdAt: new Date().toISOString(),
        })),
      );
      this.storage.save();
      return;
    }

    await this.database.transaction(async (tx) => {
      await tx.insert(workflowRecords).values({
        entityType: 'PT_STATEMENT',
        recordId: statement.id,
        unitId: statement.unitId,
        jurisdictionId: null,
        status: statement.status,
        payload: statement,
      });
      if (employees.length > 0) {
        await tx.insert(ptStatementLines).values(
          employees.map((employee, index) => ({
            unitId: statement.unitId,
            statementId: statement.id,
            lineNumber: index + 1,
            employeeName: employee.name,
            ptAmount: employee.pt,
          })),
        );
      }
    });
  }

  async listStatementLines(
    unitId: string,
    statementId: string,
  ): Promise<PtStatementLineRecord[]> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      return this.storage.db.ptStatementLines
        .filter(
          (line) => line.unitId === unitId && line.statementId === statementId,
        )
        .sort((left, right) => left.lineNumber - right.lineNumber);
    }
    const rows = await this.database
      .select()
      .from(ptStatementLines)
      .where(
        and(
          eq(ptStatementLines.unitId, unitId),
          eq(ptStatementLines.statementId, statementId),
        ),
      )
      .orderBy(asc(ptStatementLines.lineNumber));
    return rows.map(toLineRecord);
  }

  async listStatementPayments(
    unitId: string,
    statementId: string,
  ): Promise<PtEmployeePaymentRecord[]> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      return this.storage.db.ptEmployeePayments
        .filter(
          (payment) =>
            payment.unitId === unitId && payment.statementId === statementId,
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    }
    const rows = await this.database
      .select()
      .from(ptPayments)
      .where(
        and(
          eq(ptPayments.unitId, unitId),
          eq(ptPayments.statementId, statementId),
        ),
      )
      .orderBy(desc(ptPayments.createdAt));
    return rows.map(toPaymentRecord);
  }

  async findPaymentByIdempotencyKey(
    unitId: string,
    idempotencyKey: string,
  ): Promise<PtEmployeePaymentRecord | undefined> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      return this.storage.db.ptEmployeePayments.find(
        (payment) =>
          payment.unitId === unitId &&
          payment.idempotencyKey === idempotencyKey,
      );
    }
    const [payment] = await this.database
      .select()
      .from(ptPayments)
      .where(
        and(
          eq(ptPayments.unitId, unitId),
          eq(ptPayments.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return payment ? toPaymentRecord(payment) : undefined;
  }

  async reservePayment(input: {
    unitId: string;
    statementId: string;
    lineIds: string[];
    paymentMode: PtPaymentMode;
    idempotencyKey: string;
    transactionId: string;
  }): Promise<PtEmployeePaymentRecord> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      const existing = this.storage.db.ptEmployeePayments.find(
        (payment) =>
          payment.unitId === input.unitId &&
          payment.idempotencyKey === input.idempotencyKey,
      );
      if (existing) return existing;
      const selected = this.storage.db.ptStatementLines.filter(
        (line) =>
          line.unitId === input.unitId &&
          line.statementId === input.statementId &&
          input.lineIds.includes(line.id),
      );
      if (
        selected.length !== input.lineIds.length ||
        selected.some((line) => line.status !== 'UNPAID')
      ) {
        throw new ConflictException(
          'One or more selected employees are already being paid or have been paid.',
        );
      }
      const amount = Math.round(
        selected.reduce((total, line) => total + line.ptAmount, 0) * 100,
      ) / 100;
      if (amount <= 0) {
        throw new BadRequestException('The selected employees have no PT due.');
      }
      const payment: PtEmployeePaymentRecord = {
        id: randomUUID(),
        unitId: input.unitId,
        statementId: input.statementId,
        amount,
        employeeCount: selected.length,
        paymentMode: input.paymentMode,
        status: 'PENDING',
        idempotencyKey: input.idempotencyKey,
        transactionId: input.transactionId,
        createdAt: new Date().toISOString(),
      };
      this.storage.db.ptEmployeePayments.unshift(payment);
      for (const line of selected) {
        line.status = 'PENDING';
        line.paymentId = payment.id;
      }
      this.storage.save();
      return payment;
    }

    try {
      return await this.database.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(ptPayments)
          .where(
            and(
              eq(ptPayments.unitId, input.unitId),
              eq(ptPayments.idempotencyKey, input.idempotencyKey),
            ),
          )
          .limit(1);
        if (existing) return toPaymentRecord(existing);

        const selected = await tx
          .select()
          .from(ptStatementLines)
          .where(
            and(
              eq(ptStatementLines.unitId, input.unitId),
              eq(ptStatementLines.statementId, input.statementId),
              inArray(ptStatementLines.id, input.lineIds),
            ),
          )
          .for('update');
        if (
          selected.length !== input.lineIds.length ||
          selected.some((line) => line.status !== 'UNPAID')
        ) {
          throw new ConflictException(
            'One or more selected employees are already being paid or have been paid.',
          );
        }
        const amountPaise = selected.reduce(
          (total, line) => total + Math.round(line.ptAmount * 100),
          0,
        );
        if (amountPaise <= 0) {
          throw new BadRequestException('The selected employees have no PT due.');
        }
        const [payment] = await tx
          .insert(ptPayments)
          .values({
            unitId: input.unitId,
            statementId: input.statementId,
            amount: amountPaise / 100,
            employeeCount: selected.length,
            paymentMode: input.paymentMode,
            idempotencyKey: input.idempotencyKey,
            transactionId: input.transactionId,
          })
          .returning();
        await tx
          .update(ptStatementLines)
          .set({ status: 'PENDING', paymentId: payment.id })
          .where(inArray(ptStatementLines.id, input.lineIds));
        return toPaymentRecord(payment);
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        const [existing] = await this.database
          .select()
          .from(ptPayments)
          .where(
            and(
              eq(ptPayments.unitId, input.unitId),
              eq(ptPayments.idempotencyKey, input.idempotencyKey),
            ),
          )
          .limit(1);
        if (existing) return toPaymentRecord(existing);
      }
      throw error;
    }
  }

  async findPayment(
    unitId: string,
    paymentId: string,
  ): Promise<PtEmployeePaymentRecord> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      const payment = this.storage.db.ptEmployeePayments.find(
        (item) => item.id === paymentId && item.unitId === unitId,
      );
      if (!payment) throw new NotFoundException('PT payment not found.');
      return payment;
    }
    const [payment] = await this.database
      .select()
      .from(ptPayments)
      .where(and(eq(ptPayments.id, paymentId), eq(ptPayments.unitId, unitId)))
      .limit(1);
    if (!payment) throw new NotFoundException('PT payment not found.');
    return toPaymentRecord(payment);
  }

  async completePayment(
    unitId: string,
    paymentId: string,
    outcome: PtPaymentOutcome,
  ): Promise<PtPaymentReceiptData> {
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      const payment = this.storage.db.ptEmployeePayments.find(
        (item) => item.id === paymentId && item.unitId === unitId,
      );
      if (!payment) throw new NotFoundException('PT payment not found.');
      const statement = this.storage.db.ptStatements.find(
        (item) => item.id === payment.statementId && item.unitId === unitId,
      );
      if (!statement) throw new NotFoundException('PT statement not found.');
      if (payment.status === 'PENDING') {
        const lines = this.storage.db.ptStatementLines.filter(
          (line) => line.paymentId === payment.id && line.unitId === unitId,
        );
        payment.confirmedAt = new Date().toISOString();
        if (outcome === 'FAILED') {
          payment.status = 'FAILED';
          for (const line of lines) {
            line.status = 'UNPAID';
            delete line.paymentId;
          }
        } else {
          payment.status = 'SUCCESS';
          const sequence = this.storage.db.ptReceiptSequences[unitId] ?? 1;
          this.storage.db.ptReceiptSequences[unitId] = sequence + 1;
          payment.receiptNumber = receiptNumber(unitId, sequence);
          for (const line of lines) line.status = 'PAID';
          const unpaid = this.storage.db.ptStatementLines.some(
            (line) =>
              line.unitId === unitId &&
              line.statementId === statement.id &&
              line.status !== 'PAID',
          );
          if (!unpaid) {
            statement.status = 'PAID';
            statement.receiptNo = payment.receiptNumber;
          }
        }
        this.storage.save();
      }
      return {
        payment,
        statement,
        employees: this.storage.db.ptStatementLines
          .filter(
            (line) =>
              line.unitId === unitId && line.paymentId === payment.id,
          )
          .sort((left, right) => left.lineNumber - right.lineNumber),
      };
    }

    return this.database.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(ptPayments)
        .where(and(eq(ptPayments.id, paymentId), eq(ptPayments.unitId, unitId)))
        .for('update');
      if (!row) throw new NotFoundException('PT payment not found.');
      const [statementRow] = await tx
        .select()
        .from(workflowRecords)
        .where(
          and(
            eq(workflowRecords.entityType, 'PT_STATEMENT'),
            eq(workflowRecords.recordId, row.statementId),
            eq(workflowRecords.unitId, unitId),
          ),
        )
        .for('update');
      if (!statementRow) throw new NotFoundException('PT statement not found.');
      const statement = statementRow.payload as PtStatementRecord;
      let payment = toPaymentRecord(row);

      if (payment.status === 'PENDING') {
        const now = new Date();
        const pendingLines = await tx
          .select({ id: ptStatementLines.id })
          .from(ptStatementLines)
          .where(
            and(
              eq(ptStatementLines.unitId, unitId),
              eq(ptStatementLines.paymentId, paymentId),
              eq(ptStatementLines.status, 'PENDING'),
            ),
          )
          .for('update');
        if (pendingLines.length === 0) {
          throw new ConflictException('No employees are reserved for this payment.');
        }
        if (outcome === 'FAILED') {
          await tx
            .update(ptStatementLines)
            .set({ status: 'UNPAID', paymentId: null })
            .where(
              and(
                eq(ptStatementLines.unitId, unitId),
                eq(ptStatementLines.paymentId, paymentId),
              ),
            );
          await tx
            .update(ptPayments)
            .set({ status: 'FAILED', confirmedAt: now })
            .where(eq(ptPayments.id, paymentId));
          payment = { ...payment, status: 'FAILED', confirmedAt: now.toISOString() };
        } else {
          const [sequence] = await tx
            .insert(ptReceiptSequences)
            .values({
              unitId,
              nextReceiptNumber: 2,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: ptReceiptSequences.unitId,
              set: {
                nextReceiptNumber: sql`${ptReceiptSequences.nextReceiptNumber} + 1`,
                updatedAt: now,
              },
            })
            .returning({ nextReceiptNumber: ptReceiptSequences.nextReceiptNumber });
          const next = sequence.nextReceiptNumber;
          const receipt = receiptNumber(unitId, next - 1);
          await tx
            .update(ptStatementLines)
            .set({ status: 'PAID' })
            .where(
              and(
                eq(ptStatementLines.unitId, unitId),
                eq(ptStatementLines.paymentId, paymentId),
              ),
            );
          await tx
            .update(ptPayments)
            .set({
              status: 'SUCCESS',
              receiptNumber: receipt,
              confirmedAt: now,
            })
            .where(eq(ptPayments.id, paymentId));
          payment = {
            ...payment,
            status: 'SUCCESS',
            receiptNumber: receipt,
            confirmedAt: now.toISOString(),
          };
          const [unpaidLine] = await tx
            .select({ id: ptStatementLines.id })
            .from(ptStatementLines)
            .where(
              and(
                eq(ptStatementLines.unitId, unitId),
                eq(ptStatementLines.statementId, statement.id),
                sql`${ptStatementLines.status} <> 'PAID'`,
              ),
            )
            .limit(1);
          if (!unpaidLine) {
            statement.status = 'PAID';
            statement.receiptNo = receipt;
            await tx
              .update(workflowRecords)
              .set({ status: statement.status, payload: statement, updatedAt: now })
              .where(
                and(
                  eq(workflowRecords.entityType, 'PT_STATEMENT'),
                  eq(workflowRecords.recordId, statement.id),
                  eq(workflowRecords.unitId, unitId),
                ),
              );
          }
        }
      }

      const employeeRows = await tx
        .select()
        .from(ptStatementLines)
        .where(
          and(
            eq(ptStatementLines.unitId, unitId),
            eq(ptStatementLines.paymentId, paymentId),
          ),
        )
        .orderBy(asc(ptStatementLines.lineNumber));
      return {
        payment,
        statement,
        employees: employeeRows.map(toLineRecord),
      };
    });
  }

  async getReceipt(
    unitId: string,
    paymentId: string,
  ): Promise<PtPaymentReceiptData> {
    const payment = await this.findPayment(unitId, paymentId);
    if (payment.status !== 'SUCCESS' || !payment.receiptNumber) {
      throw new NotFoundException('A successful payment receipt is not available.');
    }
    if (process.env.NODE_ENV !== 'production' && !this.database) {
      const statement = this.storage.db.ptStatements.find(
        (item) => item.id === payment.statementId && item.unitId === unitId,
      );
      if (!statement) throw new NotFoundException('PT statement not found.');
      const employees = this.storage.db.ptStatementLines
        .filter((line) => line.paymentId === payment.id && line.unitId === unitId)
        .sort((left, right) => left.lineNumber - right.lineNumber);
      return { payment, statement, employees };
    }
    const [statementRow] = await this.database
      .select()
      .from(workflowRecords)
      .where(
        and(
          eq(workflowRecords.entityType, 'PT_STATEMENT'),
          eq(workflowRecords.recordId, payment.statementId),
          eq(workflowRecords.unitId, unitId),
        ),
      )
      .limit(1);
    if (!statementRow) throw new NotFoundException('PT statement not found.');
    const employees = await this.listStatementLines(unitId, payment.statementId);
    return {
      payment,
      statement: statementRow.payload as PtStatementRecord,
      employees: employees.filter((line) => line.paymentId === payment.id),
    };
  }
}
