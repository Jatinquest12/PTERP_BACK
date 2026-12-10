import { createCipheriv, createHmac, randomBytes, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env');
const { DATABASE_URL, PTERP_PAN_ENCRYPTION_KEY } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required.');
if (!PTERP_PAN_ENCRYPTION_KEY) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required to import GIDC unit PANs.');
}
const key = Buffer.from(PTERP_PAN_ENCRYPTION_KEY, 'base64');
if (key.length !== 32) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
}

function encryptPan(pan) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(pan.trim().toUpperCase(), 'utf8'),
    cipher.final(),
  ]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

function fingerprintPan(pan) {
  return createHmac('sha256', key)
    .update(pan.trim().toUpperCase())
    .digest('hex');
}

function auditHash(item, prevHash) {
  return createHash('sha256')
    .update(
      `${item.seq}|${item.timestamp}|${item.actorId}|${item.action}|${item.entityType}|${item.entityId}|${item.summary}|${prevHash}`,
    )
    .digest('hex');
}

const sourcePath = resolve(process.cwd(), 'data', 'pterp-db.json');
const legacy = JSON.parse(await readFile(sourcePath, 'utf8'));
const client = new pg.Client({ connectionString: DATABASE_URL });
const counts = { jurisdictions: 0, estates: 0, units: 0, ledgerEntries: 0, auditEntries: 0 };

try {
  await client.connect();
  await client.query('BEGIN');

  const jurisdictionIds = new Set((legacy.jurisdictions ?? []).map((item) => item.id));
  for (const estate of legacy.estates ?? []) {
    if (!jurisdictionIds.has(estate.jurisdictionId)) {
      throw new Error(`Estate ${estate.id} references an unknown jurisdiction.`);
    }
    const result = await client.query(
      `INSERT INTO gidc_estates
        (id, code, name_en, name_gu, region, jurisdiction_id, district)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO NOTHING`,
      [estate.id, estate.code, estate.nameEn, estate.nameGu, estate.region, estate.jurisdictionId, estate.district],
    );
    counts.estates += result.rowCount ?? 0;
  }

  for (const jurisdiction of legacy.jurisdictions ?? []) {
    const result = await client.query(
      `INSERT INTO gidc_jurisdictions
        (id, code, name_en, name_gu, region, officer_user_ids)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [
        jurisdiction.id,
        jurisdiction.code,
        jurisdiction.nameEn,
        jurisdiction.nameGu,
        jurisdiction.region,
        JSON.stringify(jurisdiction.officerUserIds ?? []),
      ],
    );
    counts.jurisdictions += result.rowCount ?? 0;
  }

  const estateIds = new Set((legacy.estates ?? []).map((item) => item.id));
  for (const unit of legacy.units ?? []) {
    if (!estateIds.has(unit.estateId) || !jurisdictionIds.has(unit.jurisdictionId)) {
      throw new Error(`Unit ${unit.id} references an unknown estate or jurisdiction.`);
    }
    const pan = typeof unit.pan === 'string' ? unit.pan.trim().toUpperCase() : '';
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new Error(`Unit ${unit.id} has invalid PAN; no rows were committed.`);
    }
    const result = await client.query(
      `INSERT INTO gidc_unit_masters
        (id, gidc_unit_id, name, estate_id, plot_no, jurisdiction_id, pan_encrypted,
         pan_fingerprint, constitution, ptrc_number, ptec_number, registered_headcount,
         address, bank_account_masked, ifsc, authorised_signatory_name,
         authorised_signatory_mobile, authorised_signatory_email,
         verified_first_login, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (id) DO NOTHING`,
      [
        unit.id,
        unit.gidcUnitId,
        unit.name,
        unit.estateId,
        unit.plotNo,
        unit.jurisdictionId,
        encryptPan(pan),
        fingerprintPan(pan),
        unit.constitution,
        unit.ptrcNumber ?? null,
        unit.ptecNumber ?? null,
        unit.registeredHeadcount,
        unit.address,
        unit.bankAccountMasked,
        unit.ifsc,
        unit.authorisedSignatoryName,
        unit.authorisedSignatoryMobile,
        unit.authorisedSignatoryEmail,
        Boolean(unit.verifiedFirstLogin),
        unit.status,
      ],
    );
    counts.units += result.rowCount ?? 0;
  }

  for (const ledger of legacy.unitLedgers ?? []) {
    const balance = Number(ledger.creditBalance);
    if (!Number.isFinite(balance) || balance < 0) {
      throw new Error(`Unit ${ledger.unitId} has invalid opening credit balance.`);
    }
    if (balance === 0) continue;
    const result = await client.query(
      `INSERT INTO unit_ledger_entries
        (id, unit_id, amount, entry_type, reference_type, reference_id, description, created_by)
       VALUES ($1,$2,$3,'OPENING_BALANCE','LEGACY_IMPORT',$4,$5,'system:migration')
       ON CONFLICT (id) DO NOTHING`,
      [
        `OPENING-${ledger.unitId}`,
        ledger.unitId,
        balance.toFixed(2),
        ledger.unitId,
        'Opening balance imported from legacy ledger',
      ],
    );
    counts.ledgerEntries += result.rowCount ?? 0;
  }

  const audits = [...(legacy.auditLogs ?? [])].sort((a, b) => a.seq - b.seq);
  let prevHash = 'GENESIS-GIDC-PT-2026';
  for (const item of audits) {
    if (item.prevHash !== prevHash || auditHash(item, prevHash) !== item.hash) {
      throw new Error(`Legacy audit chain is invalid at sequence ${item.seq}; no rows were committed.`);
    }
    const result = await client.query(
      `INSERT INTO audit_log_entries
        (seq, id, occurred_at, actor_id, actor_name, actor_role, action,
         entity_type, entity_id, summary, source, prev_hash, hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (seq) DO NOTHING`,
      [
        item.seq,
        item.id,
        new Date(item.timestamp),
        item.actorId,
        item.actorName,
        item.actorRole,
        item.action,
        item.entityType,
        item.entityId,
        item.summary,
        item.source,
        item.prevHash,
        item.hash,
      ],
    );
    counts.auditEntries += result.rowCount ?? 0;
    prevHash = item.hash;
  }

  await client.query('COMMIT');
  console.log(`GIDC master and audit import complete: ${JSON.stringify(counts)}.`);
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
