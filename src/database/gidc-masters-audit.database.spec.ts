import { existsSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { AuditService } from '../common/audit.service.js';
import { StorageService } from '../common/storage.service.js';
import { AuditPersistenceService } from './audit-persistence.service.js';
import { GidcMasterPersistenceService } from './gidc-master-persistence.service.js';
import { UnitLedgerPersistenceService } from './unit-ledger-persistence.service.js';
import { WorkflowPersistenceService } from './workflow-persistence.service.js';
import {
  schema,
  gidcUnitMasters,
  unitLedgerEntries,
  workflowRecords,
} from './schema.js';
import { randomUUID } from 'node:crypto';

if (
  (!process.env.TEST_DATABASE_URL || !process.env.PTERP_PAN_ENCRYPTION_KEY) &&
  existsSync('.env')
) {
  process.loadEnvFile('.env');
}
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)(
  'GIDC masters and audit PostgreSQL integration',
  () => {
    let pool: Pool;
    let database: NodePgDatabase<typeof schema>;
    let masters: GidcMasterPersistenceService;
    let audit: AuditService;
    let ledger: UnitLedgerPersistenceService;
    let workflows: WorkflowPersistenceService;
    const testUnitId = `ledger-test-${randomUUID()}`;
    const workflowTestId = `workflow-test-${randomUUID()}`;

    beforeAll(async () => {
      pool = new Pool({ connectionString: testDatabaseUrl });
      database = drizzle(pool, { schema });
      masters = new GidcMasterPersistenceService(database);
      audit = new AuditService(
        new StorageService(),
        new AuditPersistenceService(database),
      );
      ledger = new UnitLedgerPersistenceService(database);
      workflows = new WorkflowPersistenceService(database);
    });

    afterAll(async () => {
      if (pool) await pool.end();
    });

    it('loads master records without exposing encryption metadata', async () => {
      const estates = await masters.listEstateMasters();
      const jurisdictions = await masters.listJurisdictions();
      const units = await masters.listUnits();
      expect(estates.length).toBeGreaterThan(0);
      expect(jurisdictions.length).toBeGreaterThan(0);
      expect(units.length).toBeGreaterThan(0);
      expect(units[0]).not.toHaveProperty('panEncrypted');
      expect(units[0]).not.toHaveProperty('panFingerprint');

      const [stored] = await database
        .select({ panEncrypted: gidcUnitMasters.panEncrypted })
        .from(gidcUnitMasters)
        .where(eq(gidcUnitMasters.id, units[0].id));
      expect(stored.panEncrypted).not.toContain(units[0].pan);
      expect(stored.panEncrypted).toMatch(/^enc:v1:/);
    });

    it('verifies the imported append-only audit chain', async () => {
      const result = await audit.verifyChain();
      expect(result.valid).toBe(true);
      expect(result.totalEntries).toBeGreaterThan(0);
    });

    it('posts credit/debit entries idempotently and prevents overdrafts', async () => {
      try {
        const opening = {
          unitId: testUnitId,
          amount: 100,
          entryType: 'CREDIT' as const,
          referenceType: 'TEST',
          referenceId: 'credit-1',
          description: 'Integration test credit',
          createdBy: 'integration-test',
        };
        expect(await ledger.postEntry(opening)).toBe(100);
        expect(await ledger.postEntry(opening)).toBe(100);
        expect(
          await ledger.postEntry({
            ...opening,
            amount: 40,
            entryType: 'DEBIT',
            referenceId: 'debit-1',
            description: 'Integration test debit',
          }),
        ).toBe(60);
        await expect(
          ledger.postEntry({
            ...opening,
            amount: 61,
            entryType: 'DEBIT',
            referenceId: 'debit-2',
            description: 'Overdraft attempt',
          }),
        ).rejects.toThrow('Insufficient available PT credit');
        expect(await ledger.getCreditBalance(testUnitId)).toBe(60);
        expect(
          await ledger.postEntry({
            ...opening,
            amount: -10,
            entryType: 'ADJUSTMENT',
            referenceId: 'adjustment-1',
            description: 'Integration test adjustment',
          }),
        ).toBe(50);
        await expect(
          ledger.postEntry({
            ...opening,
            amount: 1.001,
            referenceId: 'credit-fractional-cent',
          }),
        ).rejects.toThrow('Unit ledger entry is invalid.');
      } finally {
        await database
          .delete(unitLedgerEntries)
          .where(eq(unitLedgerEntries.unitId, testUnitId));
      }
    });

    it('persists workflow records and encrypts nested PAN values', async () => {
      try {
        const ticket = {
          id: workflowTestId,
          unitId: 'workflow-test-unit',
          status: 'OPEN',
          details: { pan: 'ABCDE1234F' },
        };
        await workflows.insert('HELPDESK_TICKET', ticket);
        const [stored] = await database
          .select({ payload: workflowRecords.payload })
          .from(workflowRecords)
          .where(
            and(
              eq(workflowRecords.entityType, 'HELPDESK_TICKET'),
              eq(workflowRecords.recordId, workflowTestId),
            ),
          );
        expect(stored.payload.details.pan).toMatch(/^enc:v1:/);
        expect(await workflows.find('HELPDESK_TICKET', workflowTestId)).toEqual(
          ticket,
        );
        await workflows.update('HELPDESK_TICKET', workflowTestId, (record) => {
          record.status = 'RESOLVED';
        });
        expect(
          (await workflows.find('HELPDESK_TICKET', workflowTestId)).status,
        ).toBe('RESOLVED');
      } finally {
        await database
          .delete(workflowRecords)
          .where(
            and(
              eq(workflowRecords.entityType, 'HELPDESK_TICKET'),
              eq(workflowRecords.recordId, workflowTestId),
            ),
          );
      }
    });
  },
);
