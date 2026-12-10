import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env');
const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required.');

const sourcePath = resolve(process.cwd(), 'data', 'pterp-db.json');
const legacy = JSON.parse(await readFile(sourcePath, 'utf8'));
const rules = legacy.ruleVersions ?? [];
if (!Array.isArray(rules)) throw new Error('Legacy ruleVersions must be an array.');

const client = new pg.Client({ connectionString: DATABASE_URL });
let inserted = 0;
try {
  await client.connect();
  await client.query('BEGIN');
  for (const rule of rules) {
    if (
      !rule.id ||
      !rule.version ||
      !/^\d{4}-\d{2}-\d{2}$/.test(rule.effectiveFrom) ||
      !['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'ARCHIVED', 'REJECTED'].includes(rule.status) ||
      !Array.isArray(rule.slabs) ||
      !Array.isArray(rule.dueDates) ||
      !rule.lateFeeInterest
    ) {
      throw new Error(`Rule ${rule.id ?? '(unknown)'} is invalid; no data was committed.`);
    }
    const result = await client.query(
      `INSERT INTO rule_versions
        (id, version, effective_from, effective_to, status, rule_data,
         prepared_by, prepared_at, approved_by, approved_at, change_note)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO NOTHING`,
      [
        rule.id,
        rule.version,
        rule.effectiveFrom,
        rule.effectiveTo ?? null,
        rule.status,
        JSON.stringify(rule),
        rule.preparedBy,
        new Date(rule.preparedAt),
        rule.approvedBy ?? null,
        rule.approvedAt ? new Date(rule.approvedAt) : null,
        rule.changeNote ?? '',
      ],
    );
    inserted += result.rowCount ?? 0;
  }
  await client.query('COMMIT');
  console.log(`Rule backfill complete. Inserted ${inserted} rule versions.`);
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
