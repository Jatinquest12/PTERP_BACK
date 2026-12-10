import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { RuleVersion } from '../common/types.js';
import { StorageService } from '../common/storage.service.js';
import { schema, ruleVersions } from '../database/schema.js';
import { EngineService } from '../engine/engine.service.js';
import { RulePersistenceService } from './rule-persistence.service.js';

if (!process.env.TEST_DATABASE_URL && existsSync('.env')) {
  process.loadEnvFile('.env');
}
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)('Rule PostgreSQL persistence integration', () => {
  let pool: Pool;
  let database: NodePgDatabase<typeof schema>;
  let persistence: RulePersistenceService;
  const id = `rule-test-${randomUUID()}`;
  const version = `integration-${randomUUID()}`;
  const rule: RuleVersion = {
    id,
    version,
    effectiveFrom: '2099-01-01',
    status: 'PENDING_APPROVAL',
    annualCap: 2500,
    partMonthMinDays: 15,
    roundingMode: 'NEAREST_RUPEE',
    slabs: [
      {
        id: 'slab-test',
        category: 'PTRC_SALARIED',
        gender: 'ALL',
        lowerLimit: 0,
        upperLimit: 10000,
        monthlyTax: 0,
      },
    ],
    payHeads: [],
    exemptions: [],
    dueDates: [],
    lateFeeInterest: {
      lateFeeBasis: 'FLAT',
      lateFeeRate: 0,
      lateFeeMin: 0,
      lateFeeMax: 0,
      interestRatePercentPerMonth: 0,
    },
    formChallanCodes: {
      ptrcFormName: 'PTRC',
      ptecFormName: 'PTEC',
      returnFormName: 'Return',
      challanHeadCode: 'TEST',
    },
    riskRules: [],
    preparedBy: 'rule-integration-test',
    preparedAt: new Date().toISOString(),
    changeNote: 'Test persisted approval state',
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: testDatabaseUrl });
    database = drizzle(pool, { schema });
    persistence = new RulePersistenceService(database);
  });

  afterAll(async () => {
    if (!pool) return;
    await database.delete(ruleVersions).where(eq(ruleVersions.id, id));
    await pool.end();
  });

  it('persists immutable version metadata, retrieves it, and records rejection', async () => {
    expect(await persistence.save(rule)).toEqual(rule);
    expect(await persistence.find(id)).toEqual(rule);
    expect(await persistence.select('2099-12-31', id)).toEqual(rule);
    const decided = await persistence.decide(id, 'REJECT', 'checker-user');
    expect(decided.status).toBe('REJECTED');
    expect(decided.approvedBy).toBe('checker-user');
    await expect(persistence.decide(id, 'APPROVE', 'checker-user')).rejects.toThrow(
      'already REJECTED',
    );
  });

  it('runs PT calculations against the database-selected approved rule', async () => {
    const active = await persistence.select('2026-10');
    const engine = new EngineService(new StorageService(), undefined, persistence);
    const result = await engine.calculateUnitReturn({
      period: '2026-10',
      employees: [
        {
          name: 'Database rule test',
          gender: 'MALE',
          payHeads: {
            basic: 15000,
            da: 0,
            hra: 0,
            bonus: 0,
            otherAllowance: 0,
          },
        },
      ],
    });
    expect(result.ruleVersionId).toBe(active.id);
    expect(result.grossPtTax).toBe(200);
  });
});
