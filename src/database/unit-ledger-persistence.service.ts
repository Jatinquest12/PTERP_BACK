import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { unitLedgerEntries, schema } from './schema.js';

export type UnitLedgerEntryType =
  | 'OPENING_BALANCE'
  | 'CREDIT'
  | 'DEBIT'
  | 'ADJUSTMENT';

function getEntryDeltaCents(entry: {
  amount: string | number;
  entryType: string;
}): number {
  const amountCents = Math.round(Number(entry.amount) * 100);
  return entry.entryType === 'DEBIT' ? -amountCents : amountCents;
}

@Injectable()
export class UnitLedgerPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async getCreditBalance(unitId: string): Promise<number> {
    const rows = await this.database
      .select({
        amount: unitLedgerEntries.amount,
        entryType: unitLedgerEntries.entryType,
      })
      .from(unitLedgerEntries)
      .where(eq(unitLedgerEntries.unitId, unitId));
    return rows.reduce((balance, row) => balance + getEntryDeltaCents(row), 0) / 100;
  }

  async postEntry(input: {
    unitId: string;
    amount: number;
    entryType: UnitLedgerEntryType;
    referenceType: string;
    referenceId: string;
    description: string;
    createdBy: string;
  }): Promise<number> {
    if (
      !input.unitId ||
      !input.referenceType ||
      !input.referenceId ||
      !input.description.trim() ||
      !input.createdBy ||
      !Number.isFinite(input.amount) ||
      input.amount === 0 ||
      Math.abs(input.amount) >= 1_000_000_000_000 ||
      Number(input.amount.toFixed(2)) !== input.amount ||
      (input.entryType !== 'ADJUSTMENT' && input.amount < 0)
    ) {
      throw new BadRequestException('Unit ledger entry is invalid.');
    }

    return this.database.transaction(async (tx) => {
      await tx.execute(
        // Per-unit serialization keeps two simultaneous debits from overspending credit.
        // hashtextextended produces a stable advisory lock key without exposing unit data.
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.unitId}, 0))`,
      );
      const [existing] = await tx
        .select()
        .from(unitLedgerEntries)
        .where(
          and(
            eq(unitLedgerEntries.unitId, input.unitId),
            eq(unitLedgerEntries.referenceType, input.referenceType),
            eq(unitLedgerEntries.referenceId, input.referenceId),
            eq(unitLedgerEntries.entryType, input.entryType),
          ),
        )
        .limit(1);
      if (existing && Number(existing.amount) !== input.amount) {
        throw new BadRequestException(
          'The ledger reference already exists with a different amount.',
        );
      }

      if (!existing) {
        const entries = await tx
          .select({
            amount: unitLedgerEntries.amount,
            entryType: unitLedgerEntries.entryType,
          })
          .from(unitLedgerEntries)
          .where(eq(unitLedgerEntries.unitId, input.unitId));
        const balanceCents = entries.reduce(
          (sum, entry) => sum + getEntryDeltaCents(entry),
          0,
        );
        const amountCents = Math.round(input.amount * 100);
        const deltaCents =
          input.entryType === 'DEBIT' ? -amountCents : amountCents;
        if (balanceCents + deltaCents < 0) {
          throw new BadRequestException('Insufficient available PT credit.');
        }
        await tx.insert(unitLedgerEntries).values({
          id: `LED-${randomUUID()}`,
          unitId: input.unitId,
          amount: input.amount.toFixed(2),
          entryType: input.entryType,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          description: input.description.trim(),
          createdBy: input.createdBy,
        });
      }
      const entries = await tx
        .select({
          amount: unitLedgerEntries.amount,
          entryType: unitLedgerEntries.entryType,
        })
        .from(unitLedgerEntries)
        .where(eq(unitLedgerEntries.unitId, input.unitId));
      return (
        entries.reduce((sum, entry) => sum + getEntryDeltaCents(entry), 0) /
        100
      );
    });
  }
}
