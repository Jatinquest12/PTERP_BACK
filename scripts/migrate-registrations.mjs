import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env');
const { DATABASE_URL, PTERP_PAN_ENCRYPTION_KEY } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required.');
if (!PTERP_PAN_ENCRYPTION_KEY) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required to migrate sensitive registration fields.');
}
const key = Buffer.from(PTERP_PAN_ENCRYPTION_KEY, 'base64');
if (key.length !== 32) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

function fingerprint(value) {
  return createHmac('sha256', key).update(value.trim().toUpperCase()).digest('hex');
}

const sourcePath = resolve(process.cwd(), 'data', 'pterp-db.json');
const legacy = JSON.parse(await readFile(sourcePath, 'utf8'));
const client = new pg.Client({ connectionString: DATABASE_URL });
let applicationsInserted = 0;
let certificatesInserted = 0;

try {
  await client.connect();
  await client.query('BEGIN');
  for (const app of legacy.registrations ?? []) {
    const pan = typeof app.pan === 'string' ? app.pan.trim().toUpperCase() : '';
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new Error(`Registration ${app.id ?? '(unknown)'} has invalid PAN; no rows were committed.`);
    }
    const bankAccount = typeof app.bankAccount === 'string' ? app.bankAccount : '';
    if (!bankAccount) {
      throw new Error(`Registration ${app.id} has no bank account value; no rows were committed.`);
    }
    const result = await client.query(
      `INSERT INTO registration_applications
        (id, application_no, type, unit_id, unit_name, applicant_name, pan_encrypted,
         pan_fingerprint, constitution, estate_id, jurisdiction_id, address, headcount,
         bank_account_encrypted, ifsc, signatory_name, documents, status, sla_deadline,
         assigned_officer_id, prepared_by, approved_by, certificate_no, qr_code_token,
         timeline, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,
         $18,$19,$20,$21,$22,$23,$24,$25::jsonb,$26)
       ON CONFLICT (id) DO NOTHING`,
      [
        app.id,
        app.applicationNo,
        app.type,
        app.unitId,
        app.unitName,
        app.applicantName,
        encrypt(pan),
        fingerprint(pan),
        app.constitution,
        app.estateId,
        app.jurisdictionId,
        app.address,
        app.headcount,
        encrypt(bankAccount),
        app.ifsc,
        app.signatoryName,
        JSON.stringify(app.documents ?? []),
        app.status,
        new Date(app.slaDeadline),
        app.assignedOfficerId ?? null,
        app.preparedBy,
        app.approvedBy ?? null,
        app.certificateNo ?? null,
        app.qrCodeToken ?? null,
        JSON.stringify(app.timeline ?? []),
        new Date(app.createdAt),
      ],
    );
    applicationsInserted += result.rowCount ?? 0;
  }

  for (const certificate of legacy.certificates ?? []) {
    const safeSummary = `${certificate.type} record for ${certificate.unitName}`;
    const result = await client.query(
      `INSERT INTO certificates
        (id, certificate_no, type, unit_id, unit_name, application_or_ref_no,
         issued_at, valid_until, status, qr_token, payload_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO NOTHING`,
      [
        certificate.id,
        certificate.certificateNo,
        certificate.type,
        certificate.unitId,
        certificate.unitName,
        certificate.applicationOrRefNo,
        new Date(certificate.issuedAt),
        certificate.validUntil ? new Date(certificate.validUntil) : null,
        certificate.status,
        certificate.qrToken,
        safeSummary,
      ],
    );
    certificatesInserted += result.rowCount ?? 0;
  }
  await client.query('COMMIT');
  console.log(
    `Registration backfill complete. Inserted ${applicationsInserted} applications and ${certificatesInserted} certificates.`,
  );
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
