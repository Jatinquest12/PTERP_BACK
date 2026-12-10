import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { EmployeeRecord } from '../common/types.js';
import { schema, employeeRecords, monthlyPays } from '../database/schema.js';
import { EmployeePersistenceService } from './employee-persistence.service.js';

if (
  (!process.env.TEST_DATABASE_URL || !process.env.PTERP_PAN_ENCRYPTION_KEY) &&
  existsSync('.env')
) {
  process.loadEnvFile('.env');
}
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)(
  'Employee PostgreSQL persistence integration',
  () => {
    let pool: Pool;
    let database: NodePgDatabase<typeof schema>;
    let persistence: EmployeePersistenceService;
    const suffix = randomUUID();
    const employeeId = `employee-test-${suffix}`;
    const unitId = `unit-test-${suffix}`;

    beforeAll(async () => {
      if (!process.env.PTERP_PAN_ENCRYPTION_KEY) {
        process.env.PTERP_PAN_ENCRYPTION_KEY =
          randomBytes(32).toString('base64');
      }
      pool = new Pool({ connectionString: testDatabaseUrl });
      database = drizzle(pool, { schema });
      persistence = new EmployeePersistenceService(database);
    });

    afterAll(async () => {
      if (!pool) return;
      await database.delete(monthlyPays).where(eq(monthlyPays.unitId, unitId));
      await database
        .delete(employeeRecords)
        .where(eq(employeeRecords.id, employeeId));
      await pool.end();
    });

    it('encrypts PANs, persists history, and upserts payroll relationally', async () => {
      const employee: EmployeeRecord = {
        id: employeeId,
        unitId,
        empCode: `E-${suffix.slice(0, 8)}`,
        name: 'Employee database test',
        gender: 'OTHER',
        pan: `ABCDE${suffix.replaceAll('-', '').slice(0, 4)}F`,
        joiningDate: '2026-01-01',
        payHeads: { basic: 10000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
        exemptionCategory: 'NONE',
        status: 'ACTIVE',
        history: [
          {
            at: new Date().toISOString(),
            by: 'integration-test',
            summary: 'Created for database integration test',
          },
        ],
      };
      const saved = await persistence.saveEmployee(employee);
      expect(saved.pan).toBe(employee.pan.toUpperCase());
      expect(saved.history).toHaveLength(1);

      const [stored] = await database
        .select({ panEncrypted: employeeRecords.panEncrypted })
        .from(employeeRecords)
        .where(eq(employeeRecords.id, employeeId));
      expect(stored.panEncrypted).not.toContain(employee.pan);
      expect(stored.panEncrypted).toMatch(/^enc:v1:/);

      const monthlyPay = {
        id: `pay-${suffix}`,
        unitId,
        period: '2026-10',
        employeeId,
        grossPay: 10000,
        ptLiablePay: 10000,
        arrears: 0,
        lopDays: 0,
        totalDaysInMonth: 31,
        exemptionCode: 'NONE',
        computedPt: 0,
        ruleVersionUsed: 'RULE-TEST',
        calculationTrace: ['test trace'],
      };
      await persistence.upsertMonthlyPay(monthlyPay);
      await persistence.upsertMonthlyPay({ ...monthlyPay, arrears: 100 });
      const [persistedPay] = await persistence.getMonthlyPays(
        unitId,
        '2026-10',
      );
      expect(persistedPay.arrears).toBe(100);
      expect(persistedPay.id).toBe(monthlyPay.id);
    });
  },
);
