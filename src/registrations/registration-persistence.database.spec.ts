import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { RegistrationApplication, CertificateRecord } from '../common/types.js';
import { schema, certificates, registrationApplications } from '../database/schema.js';
import { RegistrationPersistenceService } from './registration-persistence.service.js';

if (
  (!process.env.TEST_DATABASE_URL || !process.env.PTERP_PAN_ENCRYPTION_KEY) &&
  existsSync('.env')
) {
  process.loadEnvFile('.env');
}
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)(
  'Registration PostgreSQL persistence integration',
  () => {
    let pool: Pool;
    let database: NodePgDatabase<typeof schema>;
    let persistence: RegistrationPersistenceService;
    const suffix = randomUUID();
    const applicationId = `registration-test-${suffix}`;
    const certificateId = `certificate-test-${suffix}`;
    const pan = `ABCDE${randomBytes(2).readUInt16BE(0).toString().padStart(4, '0')}F`;
    const bankAccount = `TEST-${suffix}`;

    beforeAll(async () => {
      if (!process.env.PTERP_PAN_ENCRYPTION_KEY) {
        process.env.PTERP_PAN_ENCRYPTION_KEY =
          randomBytes(32).toString('base64');
      }
      pool = new Pool({ connectionString: testDatabaseUrl });
      database = drizzle(pool, { schema });
      persistence = new RegistrationPersistenceService(database);
    });

    afterAll(async () => {
      if (!pool) return;
      await database
        .delete(certificates)
        .where(eq(certificates.id, certificateId));
      await database
        .delete(registrationApplications)
        .where(eq(registrationApplications.id, applicationId));
      await pool.end();
    });

    it('encrypts private fields, finds duplicate PANs, and verifies certificates', async () => {
      const application: RegistrationApplication = {
        id: applicationId,
        applicationNo: `REG-TEST-${suffix}`,
        type: 'PTRC',
        unitId: `unit-test-${suffix}`,
        unitName: 'Registration persistence test',
        applicantName: 'Integration Test',
        pan,
        constitution: 'Private Limited',
        estateId: `estate-test-${suffix}`,
        jurisdictionId: `jurisdiction-test-${suffix}`,
        address: 'Integration test address',
        headcount: 1,
        bankAccount,
        ifsc: 'TEST0000001',
        signatoryName: 'Integration Test',
        documents: [],
        status: 'SUBMITTED',
        slaDeadline: new Date(Date.now() + 86_400_000).toISOString(),
        preparedBy: 'integration-test',
        timeline: [],
        createdAt: new Date().toISOString(),
      };
      const saved = await persistence.saveApplication(application);
      expect(saved.pan).toBe(pan.toUpperCase());
      expect(saved.bankAccount).toBe(bankAccount);

      const [stored] = await database
        .select({
          panEncrypted: registrationApplications.panEncrypted,
          bankAccountEncrypted: registrationApplications.bankAccountEncrypted,
        })
        .from(registrationApplications)
        .where(eq(registrationApplications.id, applicationId));
      expect(stored.panEncrypted).not.toContain(pan);
      expect(stored.bankAccountEncrypted).not.toContain(bankAccount);
      expect(stored.panEncrypted).toMatch(/^enc:v1:/);
      expect(stored.bankAccountEncrypted).toMatch(/^enc:v1:/);

      const duplicate = await persistence.findActiveDuplicatePan(
        pan,
        'PTRC',
        `other-unit-${suffix}`,
      );
      expect(duplicate?.id).toBe(applicationId);

      const certificate: CertificateRecord = {
        id: certificateId,
        certificateNo: `CERT-TEST-${suffix}`,
        type: 'PTRC',
        unitId: application.unitId,
        unitName: application.unitName,
        applicationOrRefNo: application.applicationNo,
        issuedAt: new Date().toISOString(),
        status: 'VALID',
        qrToken: `QR-TEST-${suffix}`,
        payloadSummary: 'PTRC record for Registration persistence test',
      };
      await persistence.saveCertificate(certificate);
      expect(
        (await persistence.findPublicCertificate(certificate.qrToken))
          ?.certificateNo,
      ).toBe(certificate.certificateNo);
    });
  },
);
