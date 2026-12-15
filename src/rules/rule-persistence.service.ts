import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { createInitialSeedState } from '../common/seed-data.js';
import type { RuleVersion } from '../common/types.js';
import { ruleVersions, schema } from '../database/schema.js';

@Injectable()
export class RulePersistenceService implements OnModuleInit {
  private baselineSeeded = false;
  private baselineSeedPromise: Promise<void> | null = null;

  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.ensureBaselineRulesSeeded();
    } catch {
      // Allow startup before initial migrations or during partial schema checks
    }
  }

  private async ensureBaselineRulesSeeded(): Promise<void> {
    if (this.baselineSeeded) return;
    if (this.baselineSeedPromise) return this.baselineSeedPromise;
    this.baselineSeedPromise = (async () => {
      const [existingActive] = await this.database
        .select({ id: ruleVersions.id })
        .from(ruleVersions)
        .where(inArray(ruleVersions.status, ['ACTIVE', 'ARCHIVED']))
        .limit(1);
      if (existingActive) {
        this.baselineSeeded = true;
        return;
      }
      const baselineRules = createInitialSeedState().ruleVersions;
      for (const rule of baselineRules) {
        await this.database
          .insert(ruleVersions)
          .values({
            id: rule.id,
            version: rule.version,
            effectiveFrom: rule.effectiveFrom,
            effectiveTo: rule.effectiveTo ?? null,
            status: rule.status,
            ruleData: rule,
            preparedBy: rule.preparedBy,
            preparedAt: new Date(rule.preparedAt),
            approvedBy: rule.approvedBy ?? null,
            approvedAt: rule.approvedAt ? new Date(rule.approvedAt) : null,
            changeNote: rule.changeNote,
          })
          .onConflictDoNothing();
      }
      this.baselineSeeded = true;
    })().finally(() => {
      this.baselineSeedPromise = null;
    });
    return this.baselineSeedPromise;
  }

  async list(): Promise<RuleVersion[]> {
    await this.ensureBaselineRulesSeeded();
    const rows = await this.database
      .select()
      .from(ruleVersions)
      .orderBy(desc(ruleVersions.effectiveFrom), desc(ruleVersions.preparedAt));
    return rows.map((row) => row.ruleData as RuleVersion);
  }

  async find(id: string): Promise<RuleVersion | undefined> {
    const [row] = await this.database
      .select({ ruleData: ruleVersions.ruleData })
      .from(ruleVersions)
      .where(eq(ruleVersions.id, id))
      .limit(1);
    return row?.ruleData as RuleVersion | undefined;
  }

  async select(periodEnd: string, explicitId?: string): Promise<RuleVersion> {
    if (explicitId) {
      const rule = await this.find(explicitId);
      if (!rule) throw new NotFoundException(`Rule version ${explicitId} not found`);
      return rule;
    }

    await this.ensureBaselineRulesSeeded();
    const [row] = await this.database
      .select({ ruleData: ruleVersions.ruleData })
      .from(ruleVersions)
      .where(
        sql`${ruleVersions.status} IN ('ACTIVE', 'ARCHIVED')
          AND ${ruleVersions.effectiveFrom} <= ${periodEnd}
          AND (${ruleVersions.effectiveTo} IS NULL OR ${ruleVersions.effectiveTo} >= ${periodEnd})`,
      )
      .orderBy(desc(ruleVersions.effectiveFrom))
      .limit(1);
    if (!row) {
      throw new BadRequestException(
        `No approved PT rule is effective for ${periodEnd}`,
      );
    }
    return row.ruleData as RuleVersion;
  }

  async save(rule: RuleVersion): Promise<RuleVersion> {
    const [saved] = await this.database
      .insert(ruleVersions)
      .values({
        id: rule.id,
        version: rule.version,
        effectiveFrom: rule.effectiveFrom,
        effectiveTo: rule.effectiveTo ?? null,
        status: rule.status,
        ruleData: rule,
        preparedBy: rule.preparedBy,
        preparedAt: new Date(rule.preparedAt),
        approvedBy: rule.approvedBy ?? null,
        approvedAt: rule.approvedAt ? new Date(rule.approvedAt) : null,
        changeNote: rule.changeNote,
      })
      .onConflictDoNothing()
      .returning();
    if (!saved) {
      throw new BadRequestException(
        `Rule version ${rule.version} already exists or could not be saved.`,
      );
    }
    return saved.ruleData as RuleVersion;
  }

  async decide(
    id: string,
    decision: 'APPROVE' | 'REJECT',
    actorId: string,
  ): Promise<RuleVersion> {
    return this.database.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(ruleVersions)
        .where(eq(ruleVersions.id, id))
        .for('update')
        .limit(1);
      if (!row) throw new NotFoundException(`Rule version ${id} not found`);

      const target = row.ruleData as RuleVersion;
      if (target.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(
          `Rule ${id} is already ${target.status}`,
        );
      }

      const now = new Date();
      if (decision === 'REJECT') {
        const rejected: RuleVersion = {
          ...target,
          status: 'REJECTED',
          approvedBy: actorId,
          approvedAt: now.toISOString(),
        };
        await tx
          .update(ruleVersions)
          .set({
            status: rejected.status,
            approvedBy: actorId,
            approvedAt: now,
            ruleData: rejected,
            updatedAt: now,
          })
          .where(eq(ruleVersions.id, id));
        return rejected;
      }

      const activeRows = await tx
        .select()
        .from(ruleVersions)
        .where(eq(ruleVersions.status, 'ACTIVE'))
        .for('update');
      if (
        activeRows.some(
          (activeRow) =>
            activeRow.id !== id &&
            activeRow.effectiveFrom === target.effectiveFrom,
        )
      ) {
        throw new BadRequestException(
          `An active rule already starts on ${target.effectiveFrom}.`,
        );
      }
      const nextActiveStart = activeRows
        .filter(
          (activeRow) =>
            activeRow.id !== id &&
            activeRow.effectiveFrom > target.effectiveFrom,
        )
        .map((activeRow) => activeRow.effectiveFrom)
        .sort()[0];
      const targetEnd = nextActiveStart
        ? new Date(`${nextActiveStart}T00:00:00Z`)
        : undefined;
      if (targetEnd) targetEnd.setUTCDate(targetEnd.getUTCDate() - 1);
      const nextEffectiveTo = targetEnd?.toISOString().slice(0, 10);
      const effectiveTo =
        target.effectiveTo && nextEffectiveTo
          ? target.effectiveTo < nextEffectiveTo
            ? target.effectiveTo
            : nextEffectiveTo
          : target.effectiveTo ?? nextEffectiveTo;
      for (const activeRow of activeRows) {
        const active = activeRow.ruleData as RuleVersion;
        if (active.id === id) continue;
        if (active.effectiveFrom > target.effectiveFrom) continue;
        const previousEnd = new Date(`${target.effectiveFrom}T00:00:00Z`);
        previousEnd.setUTCDate(previousEnd.getUTCDate() - 1);
        const previousEffectiveTo = previousEnd.toISOString().slice(0, 10);
        const archived: RuleVersion = {
          ...active,
          status: 'ARCHIVED',
          effectiveTo:
            active.effectiveTo &&
            active.effectiveTo < previousEffectiveTo
              ? active.effectiveTo
              : previousEffectiveTo,
        };
        await tx
          .update(ruleVersions)
          .set({
            status: archived.status,
            effectiveTo: archived.effectiveTo,
            ruleData: archived,
            updatedAt: now,
          })
          .where(eq(ruleVersions.id, active.id));
      }

      const approved: RuleVersion = {
        ...target,
        status: 'ACTIVE',
        effectiveTo,
        approvedBy: actorId,
        approvedAt: now.toISOString(),
      };
      await tx
        .update(ruleVersions)
        .set({
          status: approved.status,
          effectiveTo: approved.effectiveTo ?? null,
          approvedBy: actorId,
          approvedAt: now,
          ruleData: approved,
          updatedAt: now,
        })
        .where(eq(ruleVersions.id, id));
      return approved;
    });
  }
}
