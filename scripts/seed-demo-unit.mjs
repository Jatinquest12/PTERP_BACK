import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashPasswordScrypt } from '../dist/auth/auth-persistence.service.js';
import {
  encryptPrivateValue,
  fingerprintPan,
} from '../dist/database/pan-crypto.js';

if (existsSync('.env')) process.loadEnvFile('.env');

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

const deployment = process.env.PTERP_DEPLOYMENT_ENV ?? process.env.NODE_ENV ?? 'development';
const demoEnabled =
  process.env.DEMO_MODE === 'true' ||
  (process.env.PTERP_DEMO_AUTH_ENABLED === 'true' &&
    process.env.PTERP_SIMULATION_MODE === 'true');
if (
  deployment === 'production' ||
  (process.env.NODE_ENV === 'production' && deployment !== 'staging') ||
  !['development', 'test', 'staging'].includes(deployment) ||
  !demoEnabled
) {
  throw new Error(
    'Demo unit seeding requires development/test or explicitly configured staging with DEMO_MODE=true (or PTERP_DEMO_AUTH_ENABLED=true and PTERP_SIMULATION_MODE=true).',
  );
}

const databaseUrl = requiredEnv('DATABASE_URL');
const password = requiredEnv('PTERP_DEMO_UNIT_PASSWORD');
const encryptionKey = requiredEnv('PTERP_PAN_ENCRYPTION_KEY');
const passwordHash = await hashPasswordScrypt(password);
const email = 'yadav@admin.com';
const unitName = 'Yadav Construction';
const unitCode = 'YADAV-CONSTRUCTION';
const panPlaceholder = `DEMO-${unitCode}`;

if (
  password.length < 8 ||
  password.length > 128 ||
  !/[a-z]/.test(password) ||
  !/[A-Z]/.test(password) ||
  !/[0-9]/.test(password)
) {
  throw new Error(
    'PTERP_DEMO_UNIT_PASSWORD must be 8-128 characters and include upper-case, lower-case, and numeric characters.',
  );
}
if (!encryptionKey) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required.');
}

const { Client } = pg;
const client = new Client({ connectionString: databaseUrl });
let connected = false;
let transactionStarted = false;

try {
  await client.connect();
  connected = true;
  await client.query('BEGIN');
  transactionStarted = true;

  const existing = await client.query(
    `SELECT id, gidc_unit_id, name, registration_mode
       FROM gidc_unit_masters
      WHERE lower(gidc_unit_id) = lower($1) OR lower(name) = lower($2)
      FOR UPDATE`,
    [unitCode, unitName],
  );
  if (existing.rowCount) {
    const master = existing.rows[0];
    if (
      existing.rowCount !== 1 ||
      master.registration_mode !== 'DEMO' ||
      master.gidc_unit_id.toUpperCase() !== unitCode ||
      master.name.toLowerCase() !== unitName.toLowerCase()
    ) {
      throw new Error('A unit name or code conflicts with this demo seed.');
    }

    const account = await client.query(
      `SELECT u.id, u.status, u.password_hash, ru.id AS auth_unit_id,
              rg.id AS role_grant_id, um.id AS membership_id
         FROM users u
         JOIN units ru ON upper(ru.gidc_unit_id) = $1
         JOIN role_grants rg ON rg.user_id = u.id
              AND rg.role = 'UNIT' AND rg.scope_type = 'UNIT'
              AND rg.scope_id = ru.id::text
         JOIN unit_memberships um ON um.user_id = u.id AND um.unit_id = ru.id
              AND um.revoked_at IS NULL
        WHERE lower(u.email) = lower($2) AND u.status = 'ACTIVE'
        LIMIT 1`,
      [unitCode, email],
    );
    if (
      account.rowCount !== 1 ||
      account.rows[0].auth_unit_id !== master.id ||
      !account.rows[0].password_hash
    ) {
      throw new Error(
        'The existing Yadav demo unit is incomplete; no seed changes were applied.',
      );
    }
    await client.query('COMMIT');
    transactionStarted = false;
    console.log('Yadav Construction demo unit already seeded; no changes made.');
  } else {
    const emailConflict = await client.query(
      'SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1',
      [email],
    );
    if (emailConflict.rowCount) {
      throw new Error('The Yadav demo email is already registered.');
    }

    const unitId = randomUUID();
    const userId = randomUUID();
    const now = new Date();
    await client.query(
      `INSERT INTO units
         (id, gidc_unit_id, legal_name, pan_encrypted, estate_code,
          jurisdiction_code, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'DEMO', 'DEMO', 'ACTIVE', $5, $5)`,
      [
        unitId,
        unitCode,
        unitName,
        encryptPrivateValue(panPlaceholder),
        now,
      ],
    );
    await client.query(
      `INSERT INTO gidc_unit_masters
         (id, gidc_unit_id, name, estate_id, plot_no, jurisdiction_id,
          pan_encrypted, pan_fingerprint, constitution, registered_headcount,
          address, bank_account_masked, ifsc, authorised_signatory_name,
          authorised_signatory_mobile, authorised_signatory_email,
          verified_first_login, status, registration_mode, updated_at)
       VALUES ($1, $2, $3, 'DEMO', 'DEMO', 'DEMO', $4, $5,
          'PROPRIETORSHIP', 0, 'Demo tenant; not a verified GIDC address.',
          '****', 'DEMO0000000', $6, '0000000000', $7, true, 'ACTIVE',
          'DEMO', $8)`,
      [
        unitId,
        unitCode,
        unitName,
        encryptPrivateValue(panPlaceholder),
        fingerprintPan(panPlaceholder),
        `${unitName} Administrator`,
        email,
        now,
      ],
    );
    await client.query(
      `INSERT INTO users
         (id, username, password_hash, full_name, email, mobile,
          designation, status, failed_login_attempts, created_at, updated_at,
          password_changed_at)
       VALUES ($1, $2, $3, $4, $2, '0000000000',
          'Demo Unit Administrator', 'ACTIVE', 0, $5, $5, $5)`,
      [
        userId,
        email,
        passwordHash,
        `${unitName} Administrator`,
        now,
      ],
    );
    await client.query(
      `INSERT INTO role_grants
         (user_id, role, scope_type, scope_id, granted_by_user_id,
          granted_at, valid_from)
       VALUES ($1, 'UNIT', 'UNIT', $2, $1, $3, $3)`,
      [userId, unitId, now],
    );
    await client.query(
      `INSERT INTO unit_memberships
         (user_id, unit_id, sub_role, granted_by_user_id, granted_at)
       VALUES ($1, $2, 'SIGNATORY', $1, $3)`,
      [userId, unitId, now],
    );

    await client.query('COMMIT');
    transactionStarted = false;
    console.log('Seeded Yadav Construction demo unit and administrator.');
  }
} catch (error) {
  if (transactionStarted) await client.query('ROLLBACK');
  throw error;
} finally {
  if (connected) await client.end();
}
