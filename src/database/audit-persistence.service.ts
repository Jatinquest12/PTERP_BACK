import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { desc, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { AuditLogEntry } from '../common/types.js';
import { auditLogEntries, schema } from './schema.js';

@Injectable()
export class AuditPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async append(
    createEntry: (
      seq: number,
      timestamp: string,
      prevHash: string,
    ) => AuditLogEntry,
  ): Promise<AuditLogEntry> {
    return this.database.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(7419283651042)`);
      const [previous] = await tx
        .select()
        .from(auditLogEntries)
        .orderBy(desc(auditLogEntries.seq))
        .limit(1);
      const seq = (previous?.seq ?? 0) + 1;
      const prevHash = previous?.hash ?? 'GENESIS-GIDC-PT-2026';
      const entry = createEntry(seq, new Date().toISOString(), prevHash);
      await tx.insert(auditLogEntries).values({
        seq: entry.seq,
        id: entry.id,
        timestamp: new Date(entry.timestamp),
        actorId: entry.actorId,
        actorName: entry.actorName,
        actorRole: entry.actorRole,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        summary: entry.summary,
        source: entry.source,
        prevHash: entry.prevHash,
        hash: entry.hash,
      });
      return entry;
    });
  }

  async list(): Promise<AuditLogEntry[]> {
    const rows = await this.database
      .select()
      .from(auditLogEntries)
      .orderBy(desc(auditLogEntries.seq));
    return rows.map((row) => ({
      seq: row.seq,
      id: row.id,
      timestamp: row.timestamp.toISOString(),
      actorId: row.actorId,
      actorName: row.actorName,
      actorRole: row.actorRole as AuditLogEntry['actorRole'],
      action: row.action,
      entityType: row.entityType,
      entityId: row.entityId,
      summary: row.summary,
      source: row.source,
      prevHash: row.prevHash,
      hash: row.hash,
    }));
  }
}
