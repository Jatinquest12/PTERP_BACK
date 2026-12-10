import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env');
const { DATABASE_URL, PTERP_PAN_ENCRYPTION_KEY } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required.');
if (!PTERP_PAN_ENCRYPTION_KEY) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required to encrypt PAN values.');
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

function protectPrivateFields(value) {
  if (Array.isArray(value)) return value.map(protectPrivateFields);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([field, item]) => [
      field,
      field.toLowerCase() === 'pan' && typeof item === 'string' && item
        ? encrypt(item.trim().toUpperCase())
        : protectPrivateFields(item),
    ]),
  );
}

const collections = [
  ['PT_RETURN', 'returns'],
  ['CHALLAN', 'challans'],
  ['PAYMENT_EXCEPTION', 'paymentExceptions'],
  ['DEMAND', 'demands'],
  ['SCRUTINY_CASE', 'scrutinyCases'],
  ['REFUND_CLAIM', 'refundClaims'],
  ['APPEAL', 'appeals'],
  ['DEFAULTER', 'defaulters'],
  ['VAULT_DOCUMENT', 'vaultDocuments'],
  ['NOTIFICATION', 'notifications'],
  ['TEMPLATE', 'templates'],
  ['WORKFLOW_SLA', 'workflows'],
  ['HELPDESK_TICKET', 'tickets'],
];

const legacyPath = resolve(process.cwd(), 'data', 'pterp-db.json');
const legacy = JSON.parse(await readFile(legacyPath, 'utf8'));
const client = new pg.Client({ connectionString: DATABASE_URL });
const counts = {};

try {
  await client.connect();
  await client.query('BEGIN');
  for (const [entityType, collection] of collections) {
    let inserted = 0;
    for (const record of legacy[collection] ?? []) {
      if (!record || typeof record.id !== 'string' || !record.id.trim()) {
        throw new Error(`${collection} contains a record without a stable id.`);
      }
      const payload = protectPrivateFields(record);
      const result = await client.query(
        `INSERT INTO workflow_records
          (entity_type, record_id, unit_id, jurisdiction_id, status, payload)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (entity_type, record_id) DO NOTHING`,
        [
          entityType,
          record.id,
          typeof record.unitId === 'string' ? record.unitId : null,
          typeof record.jurisdictionId === 'string' ? record.jurisdictionId : null,
          typeof record.status === 'string' ? record.status : null,
          JSON.stringify(payload),
        ],
      );
      inserted += result.rowCount ?? 0;
    }
    counts[entityType] = inserted;
  }
  await client.query('COMMIT');
  console.log(
    `Workflow backfill complete. Inserted ${Object.entries(counts)
      .map(([type, count]) => `${type}: ${count}`)
      .join(', ')}.`,
  );
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
