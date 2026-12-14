import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { hashPasswordScrypt } from '../dist/auth/auth-persistence.service.js';
import { YADAV_DEMO_ACCOUNT_ID } from '../dist/auth/demo-accounts.js';
import {
  decryptPan,
  encryptPan,
  fingerprintPan,
} from '../dist/database/pan-crypto.js';

if (existsSync('.env')) process.loadEnvFile('.env');

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function stableUuid(value) {
  const bytes = createHash('sha256')
    .update(`pterp-yadav-demo-v1:${value}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

if (
  process.env.NODE_ENV !== 'production' ||
  process.env.PTERP_DEPLOYMENT_ENV !== 'staging' ||
  process.env.PTERP_DEMO_AUTH_ENABLED !== 'true' ||
  process.env.PTERP_SIMULATION_MODE !== 'true' ||
  process.env.PTERP_YADAV_DEMO_CONFIRMATION !== 'STAGING_ONLY'
) {
  throw new Error(
    'This provisioner only runs in explicitly confirmed staging with demo authentication and simulations enabled.',
  );
}

const databaseUrl = requiredEnv('DATABASE_URL');
const password = requiredEnv('PTERP_YADAV_DEMO_PASSWORD');
const demoOtp = requiredEnv('PTERP_YADAV_DEMO_OTP');
const gidcUnitId = requiredEnv('PTERP_YADAV_GIDC_UNIT_ID').toUpperCase();
const pan = requiredEnv('PTERP_YADAV_PAN').toUpperCase();
const estateId = requiredEnv('PTERP_YADAV_ESTATE_ID');
const jurisdictionId = requiredEnv('PTERP_YADAV_JURISDICTION_ID');
const plotNo = requiredEnv('PTERP_YADAV_PLOT_NO');
const address = requiredEnv('PTERP_YADAV_ADDRESS');
const constitution = requiredEnv('PTERP_YADAV_CONSTITUTION').toUpperCase();
const registeredHeadcount = Number(
  requiredEnv('PTERP_YADAV_REGISTERED_HEADCOUNT'),
);
const bankAccountMasked = requiredEnv('PTERP_YADAV_BANK_ACCOUNT_MASKED');
const ifsc = requiredEnv('PTERP_YADAV_IFSC').toUpperCase();
const signatoryName = requiredEnv('PTERP_YADAV_SIGNATORY_NAME');
const mobile = requiredEnv('PTERP_YADAV_MOBILE');

if (password.length < 8 || password.length > 128) {
  throw new Error(
    'PTERP_YADAV_DEMO_PASSWORD must be between 8 and 128 characters.',
  );
}
if (!/^\d{4}$/.test(demoOtp)) {
  throw new Error('PTERP_YADAV_DEMO_OTP must be exactly four digits.');
}
if (!/^[A-Z0-9-]{3,64}$/.test(gidcUnitId)) {
  throw new Error('PTERP_YADAV_GIDC_UNIT_ID has an invalid format.');
}
if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
  throw new Error('PTERP_YADAV_PAN must be a valid PAN format.');
}
if (
  ![
    'PRIVATE_LIMITED',
    'LLP',
    'PARTNERSHIP',
    'PROPRIETORSHIP',
    'PUBLIC_LIMITED',
  ].includes(constitution)
) {
  throw new Error('PTERP_YADAV_CONSTITUTION is not supported.');
}
if (!Number.isSafeInteger(registeredHeadcount) || registeredHeadcount < 0) {
  throw new Error(
    'PTERP_YADAV_REGISTERED_HEADCOUNT must be a non-negative integer.',
  );
}
if (!/[xX*]/.test(bankAccountMasked) || !/\d{4}$/.test(bankAccountMasked)) {
  throw new Error(
    'PTERP_YADAV_BANK_ACCOUNT_MASKED must be masked and end with only the final four digits.',
  );
}
if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
  throw new Error('PTERP_YADAV_IFSC has an invalid format.');
}
if (!process.env.PTERP_PAN_ENCRYPTION_KEY) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required.');
}

const estate = 'Yadav Construction';
const email = 'yadav@admin.com';
let unitId = stableUuid(`auth-unit:${gidcUnitId}`);
const unitMasterId = stableUuid(`unit-master:${gidcUnitId}`);
const encryptedPan = encryptPan(pan);
const panFingerprint = fingerprintPan(pan);
const passwordHash = await hashPasswordScrypt(password);
const { Client } = pg;
const client = new Client({ connectionString: databaseUrl });
let connected = false;
let transactionStarted = false;

try {
  await client.connect();
  connected = true;
  await client.query('BEGIN');
  transactionStarted = true;

  const estateResult = await client.query(
    `SELECT e.code AS estate_code, j.code AS jurisdiction_code
     FROM gidc_estates e
     JOIN gidc_jurisdictions j ON j.id = e.jurisdiction_id
     WHERE e.id = $1 AND j.id = $2`,
    [estateId, jurisdictionId],
  );
  if (estateResult.rows.length !== 1) {
    throw new Error(
      'The configured estate and jurisdiction must already exist and match.',
    );
  }
  const { estate_code: estateCode, jurisdiction_code: jurisdictionCode } =
    estateResult.rows[0];

  const [authUnitResult, masterUnitResult] = await Promise.all([
    client.query(
      `SELECT id, legal_name, pan_encrypted, estate_code, jurisdiction_code, status
       FROM units
       WHERE lower(gidc_unit_id) = lower($1)
       FOR UPDATE`,
      [gidcUnitId],
    ),
    client.query(
      `SELECT id, name, pan_fingerprint, estate_id, jurisdiction_id, status
       FROM gidc_unit_masters
       WHERE lower(gidc_unit_id) = lower($1)
       FOR UPDATE`,
      [gidcUnitId],
    ),
  ]);
  if (authUnitResult.rows.length > 1 || masterUnitResult.rows.length > 1) {
    throw new Error(
      'Multiple unit master records match the configured GIDC Unit ID.',
    );
  }
  if (authUnitResult.rows.length !== masterUnitResult.rows.length) {
    throw new Error(
      'The GIDC Unit ID exists in only one unit table; resolve that inconsistent record before provisioning.',
    );
  }

  if (authUnitResult.rows.length === 1) {
    const authUnit = authUnitResult.rows[0];
    const masterUnit = masterUnitResult.rows[0];
    if (
      authUnit.legal_name.trim().toLowerCase() !== estate.toLowerCase() ||
      masterUnit.name.trim().toLowerCase() !== estate.toLowerCase() ||
      decryptPan(authUnit.pan_encrypted).toUpperCase() !== pan ||
      masterUnit.pan_fingerprint !== panFingerprint ||
      authUnit.estate_code !== estateCode ||
      authUnit.jurisdiction_code !== jurisdictionCode ||
      masterUnit.estate_id !== estateId ||
      masterUnit.jurisdiction_id !== jurisdictionId ||
      authUnit.status !== 'ACTIVE' ||
      masterUnit.status !== 'ACTIVE'
    ) {
      throw new Error(
        'An existing GIDC unit record conflicts with the configured Yadav Construction details.',
      );
    }
    unitId = authUnit.id;
  } else {
    await client.query(
      `INSERT INTO units (
         id, gidc_unit_id, legal_name, pan_encrypted, estate_code,
         jurisdiction_code, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')`,
      [unitId, gidcUnitId, estate, encryptedPan, estateCode, jurisdictionCode],
    );
    await client.query(
      `INSERT INTO gidc_unit_masters (
         id, gidc_unit_id, name, estate_id, plot_no, jurisdiction_id,
         pan_encrypted, pan_fingerprint, constitution, registered_headcount,
         address, bank_account_masked, ifsc, authorised_signatory_name,
         authorised_signatory_mobile, authorised_signatory_email,
         verified_first_login, status
       )
       VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
         $15, $16, true, 'ACTIVE'
       )`,
      [
        unitMasterId,
        gidcUnitId,
        estate,
        estateId,
        plotNo,
        jurisdictionId,
        encryptedPan,
        panFingerprint,
        constitution,
        registeredHeadcount,
        address,
        bankAccountMasked,
        ifsc,
        signatoryName,
        mobile,
        email,
      ],
    );
  }

  const roleGrantId = stableUuid(
    `role-grant:${YADAV_DEMO_ACCOUNT_ID}:${unitId}`,
  );
  const membershipId = stableUuid(
    `unit-membership:${YADAV_DEMO_ACCOUNT_ID}:${unitId}`,
  );
  const existingUsers = await client.query(
    `SELECT id, username, email
     FROM users
     WHERE lower(username) = lower($1) OR lower(email) = lower($1)
     FOR UPDATE`,
    [email],
  );
  if (
    existingUsers.rows.some(
      (row) =>
        row.id !== YADAV_DEMO_ACCOUNT_ID ||
        String(row.username).toLowerCase() !== email ||
        String(row.email).toLowerCase() !== email,
    )
  ) {
    throw new Error(
      'Another account already uses yadav@admin.com; refusing to overwrite it.',
    );
  }

  const [existingUserById, existingActiveGrants, existingActiveMemberships] =
    await Promise.all([
      client.query(
        'SELECT username, email FROM users WHERE id = $1 FOR UPDATE',
        [YADAV_DEMO_ACCOUNT_ID],
      ),
      client.query(
        'SELECT id, role, scope_type, scope_id FROM role_grants WHERE user_id = $1 AND revoked_at IS NULL FOR UPDATE',
        [YADAV_DEMO_ACCOUNT_ID],
      ),
      client.query(
        'SELECT id, unit_id, sub_role FROM unit_memberships WHERE user_id = $1 AND revoked_at IS NULL FOR UPDATE',
        [YADAV_DEMO_ACCOUNT_ID],
      ),
    ]);
  if (
    existingUserById.rows.some(
      (row) =>
        String(row.username).toLowerCase() !== email ||
        String(row.email).toLowerCase() !== email,
    )
  ) {
    throw new Error(
      'The reserved Yadav demo account ID belongs to another account.',
    );
  }
  if (
    existingActiveGrants.rows.some(
      (row) =>
        row.id !== roleGrantId ||
        row.role !== 'UNIT' ||
        row.scope_type !== 'UNIT' ||
        row.scope_id !== unitId,
    ) ||
    existingActiveMemberships.rows.some(
      (row) =>
        row.id !== membershipId ||
        row.unit_id !== unitId ||
        row.sub_role !== 'SIGNATORY',
    )
  ) {
    throw new Error(
      'The Yadav demo account already has other active role or unit access; refusing to change it.',
    );
  }

  await client.query(
    `INSERT INTO users (
       id, username, password_hash, full_name, email, mobile, designation,
       status, failed_login_attempts, password_changed_at
     )
     VALUES ($1, $2, $3, $4, $2, $5, 'Unit Authorised Signatory', 'ACTIVE', 0, now())
     ON CONFLICT (id) DO UPDATE SET
       password_hash = EXCLUDED.password_hash,
       full_name = EXCLUDED.full_name,
       email = EXCLUDED.email,
       mobile = EXCLUDED.mobile,
       status = 'ACTIVE',
       failed_login_attempts = 0,
       locked_until = NULL,
       password_changed_at = now(),
       updated_at = now()`,
    [YADAV_DEMO_ACCOUNT_ID, email, passwordHash, signatoryName, mobile],
  );
  await client.query(
    `INSERT INTO role_grants (
       id, user_id, role, scope_type, scope_id, granted_by_user_id
     )
     VALUES ($1, $2, 'UNIT', 'UNIT', $3, $2)
     ON CONFLICT (id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       role = EXCLUDED.role,
       scope_type = EXCLUDED.scope_type,
       scope_id = EXCLUDED.scope_id,
       granted_by_user_id = EXCLUDED.granted_by_user_id,
       valid_from = now(),
       valid_until = NULL,
       revoked_at = NULL`,
    [roleGrantId, YADAV_DEMO_ACCOUNT_ID, unitId],
  );
  await client.query(
    `INSERT INTO unit_memberships (
       id, user_id, unit_id, sub_role, granted_by_user_id
     )
     VALUES ($1, $2, $3, 'SIGNATORY', $2)
     ON CONFLICT (id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       unit_id = EXCLUDED.unit_id,
       sub_role = EXCLUDED.sub_role,
       granted_by_user_id = EXCLUDED.granted_by_user_id,
       revoked_at = NULL,
       revocation_reason = NULL`,
    [membershipId, YADAV_DEMO_ACCOUNT_ID, unitId],
  );
  await client.query(
    `UPDATE gidc_unit_masters
     SET verified_first_login = true, updated_at = now()
     WHERE lower(gidc_unit_id) = lower($1)`,
    [gidcUnitId],
  );

  await client.query('COMMIT');
  transactionStarted = false;
  console.log(
    'Provisioned the Yadav Construction staging unit account. No employee, payroll, return, or payment demo records were created.',
  );
} catch (error) {
  if (transactionStarted) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        'Yadav staging provisioning failed and could not be rolled back.',
      );
    }
  }
  throw error;
} finally {
  if (connected) await client.end();
}
