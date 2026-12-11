import { Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { StorageService } from './storage.service.js';
import type { AuditLogEntry, StakeholderRole } from './types.js';
import { AuditPersistenceService } from '../database/audit-persistence.service.js';
import { assertProductionDependencies } from './production-readiness.js';

export interface LogAuditInput {
  actorId: string;
  actorName: string;
  actorRole: StakeholderRole | 'PUBLIC';
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  source?: string;
}

@Injectable()
export class AuditService {
  constructor(
    private readonly storage: StorageService,
    @Optional() private readonly persistence?: AuditPersistenceService,
  ) {
    assertProductionDependencies('AuditService', { persistence });
  }

  private computeHash(
    seq: number,
    timestamp: string,
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    summary: string,
    prevHash: string,
  ): string {
    return createHash('sha256')
      .update(`${seq}|${timestamp}|${actorId}|${action}|${entityType}|${entityId}|${summary}|${prevHash}`)
      .digest('hex');
  }

  async log(input: LogAuditInput): Promise<AuditLogEntry> {
    if (this.persistence) {
      return this.persistence.append((seq, timestamp, prevHash) => {
        const id = `AUD-${String(seq).padStart(4, '0')}`;
        return {
          seq,
          id,
          timestamp,
          actorId: input.actorId,
          actorName: input.actorName,
          actorRole: input.actorRole,
          action: input.action,
          entityType: input.entityType,
          entityId: input.entityId,
          summary: input.summary,
          source: input.source ?? 'WEB_PORTAL',
          prevHash,
          hash: this.computeHash(
            seq,
            timestamp,
            input.actorId,
            input.action,
            input.entityType,
            input.entityId,
            input.summary,
            prevHash,
          ),
        };
      });
    }

    const logs = this.storage.db.auditLogs;
    const prev = logs[logs.length - 1];
    const seq = prev ? prev.seq + 1 : 1;
    const prevHash = prev ? prev.hash : 'GENESIS-GIDC-PT-2026';
    const timestamp = new Date().toISOString();
    const id = `AUD-${String(seq).padStart(4, '0')}`;
    const hash = this.computeHash(
      seq,
      timestamp,
      input.actorId,
      input.action,
      input.entityType,
      input.entityId,
      input.summary,
      prevHash,
    );

    const entry: AuditLogEntry = {
      seq,
      id,
      timestamp,
      actorId: input.actorId,
      actorName: input.actorName,
      actorRole: input.actorRole,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      summary: input.summary,
      source: input.source ?? 'WEB_PORTAL',
      prevHash,
      hash,
    };

    logs.push(entry);
    this.storage.save();
    return entry;
  }

  async list(): Promise<AuditLogEntry[]> {
    if (this.persistence) return this.persistence.list();
    return this.storage.db.auditLogs;
  }

  async verifyChain(): Promise<{
    valid: boolean;
    totalEntries: number;
    brokenAtSeq?: number;
  }> {
    const logs = this.persistence
      ? (await this.persistence.list()).sort((a, b) => a.seq - b.seq)
      : this.storage.db.auditLogs;
    let expectedPrev = 'GENESIS-GIDC-PT-2026';
    for (const item of logs) {
      if (item.prevHash !== expectedPrev) {
        return { valid: false, totalEntries: logs.length, brokenAtSeq: item.seq };
      }
      const recomputed = this.computeHash(
        item.seq,
        item.timestamp,
        item.actorId,
        item.action,
        item.entityType,
        item.entityId,
        item.summary,
        item.prevHash,
      );
      if (recomputed !== item.hash) {
        return { valid: false, totalEntries: logs.length, brokenAtSeq: item.seq };
      }
      expectedPrev = item.hash;
    }
    return { valid: true, totalEntries: logs.length };
  }
}
