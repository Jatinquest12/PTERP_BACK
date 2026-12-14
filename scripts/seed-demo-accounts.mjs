import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { hashPasswordScrypt } from '../dist/auth/auth-persistence.service.js';
import { DEMO_ACCOUNT_ROLES } from '../dist/auth/demo-accounts.js';
import { encryptPan, fingerprintPan } from '../dist/database/pan-crypto.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const databaseUrl = process.env.DATABASE_URL;
const password = process.env.PTERP_DEMO_PASSWORD;
const allowedUsernames = Object.keys(DEMO_ACCOUNT_ROLES);

if (
  process.env.NODE_ENV !== 'production' ||
  process.env.PTERP_DEPLOYMENT_ENV !== 'staging' ||
  process.env.PTERP_DEMO_AUTH_ENABLED !== 'true' ||
  process.env.PTERP_SIMULATION_MODE !== 'true'
) {
  throw new Error(
    'Demo accounts can only be seeded when NODE_ENV=production, PTERP_DEPLOYMENT_ENV=staging, PTERP_DEMO_AUTH_ENABLED=true, and PTERP_SIMULATION_MODE=true.',
  );
}
if (!databaseUrl) throw new Error('DATABASE_URL is required.');
if (process.env.PTERP_DEMO_DATA_CONFIRMATION !== 'SYNTHETIC_ONLY') {
  throw new Error(
    'Set PTERP_DEMO_DATA_CONFIRMATION=SYNTHETIC_ONLY only after verifying this database contains no real data.',
  );
}
if (!password || password.length < 8 || password.length > 128) {
  throw new Error('PTERP_DEMO_PASSWORD must be between 8 and 128 characters.');
}
if (!process.env.PTERP_PAN_ENCRYPTION_KEY) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required for demo unit data.');
}

const { Client } = pg;
const client = new Client({ connectionString: databaseUrl });
let connected = false;
let transactionStarted = false;

function stableUuid(value) {
  const bytes = createHash('sha256')
    .update(`pterp-demo-v1:${value}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const demoUsers = Object.entries(DEMO_ACCOUNT_ROLES)
  .filter(([username]) => username !== 'yadav@admin.com')
  .map(([username, role], index) => ({
    username,
    role,
    id: stableUuid(`user:${username}`),
    fullName: `Demo ${role.replaceAll('_', ' ')}`,
    designation: `Prototype ${role.replaceAll('_', ' ')}`,
    mobile: `+155555501${String(index + 1).padStart(2, '0')}`,
  }));
const usersByName = new Map(demoUsers.map((user) => [user.username, user]));
const unitUser = usersByName.get('unit@admin.com');
const associateUser = usersByName.get('associate@admin.com');
const systemAdmin = usersByName.get('sysadmin@admin.com');
if (!unitUser || !associateUser || !systemAdmin) {
  throw new Error('The required demo roles are not configured.');
}

const jurisdictionId = 'DEMO-JURISDICTION';
const estateId = 'DEMO-ESTATE';
const gidcUnitId = 'DEMO-UNIT-001';
const authUnitId = stableUuid('auth-unit:DEMO-UNIT-001');
const unitMasterId = 'DEMO-UNIT-MASTER-001';
const demoPan = 'DEMOU1234A';
const encryptedPan = encryptPan(demoPan);
const panFingerprint = fingerprintPan(demoPan);
const now = new Date();
const validUntil = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

try {
  await client.connect();
  connected = true;
  await client.query('BEGIN');
  transactionStarted = true;

  const existingUsers = await client.query(
    'SELECT username FROM users ORDER BY username',
  );
  const unexpectedUsers = existingUsers.rows.filter(
    (row) => !allowedUsernames.includes(String(row.username).toLowerCase()),
  );
  if (unexpectedUsers.length > 0) {
    throw new Error(
      'Refusing to seed a database containing non-demo users. Use a dedicated synthetic demo database.',
    );
  }

  await client.query(
    `INSERT INTO gidc_jurisdictions (id, code, name_en, name_gu, region)
     VALUES ($1, 'DEMO', 'Demo Jurisdiction', 'Demo Jurisdiction', 'Demo Region')
     ON CONFLICT (id) DO UPDATE SET
       code = EXCLUDED.code,
       name_en = EXCLUDED.name_en,
       name_gu = EXCLUDED.name_gu,
       region = EXCLUDED.region,
       updated_at = now()`,
    [jurisdictionId],
  );
  await client.query(
    `INSERT INTO gidc_estates (id, code, name_en, name_gu, region, jurisdiction_id, district)
     VALUES ($1, 'DEMO-ESTATE', 'Demo Estate', 'Demo Estate', 'Demo Region', $2, 'Demo District')
     ON CONFLICT (id) DO UPDATE SET
       code = EXCLUDED.code,
       name_en = EXCLUDED.name_en,
       name_gu = EXCLUDED.name_gu,
       region = EXCLUDED.region,
       jurisdiction_id = EXCLUDED.jurisdiction_id,
       district = EXCLUDED.district,
       updated_at = now()`,
    [estateId, jurisdictionId],
  );

  const unitIdByGidcId = await client.query(
    'SELECT id FROM units WHERE lower(gidc_unit_id) = lower($1)',
    [gidcUnitId],
  );
  if (unitIdByGidcId.rows.length > 1) {
    throw new Error('Multiple units use the reserved demo unit identifier.');
  }
  const unitId = unitIdByGidcId.rows[0]?.id ?? authUnitId;
  await client.query(
    `INSERT INTO units (id, gidc_unit_id, legal_name, pan_encrypted, estate_code, jurisdiction_code, status)
     VALUES ($1, $2, 'Demo Manufacturing Unit', $3, 'DEMO-ESTATE', 'DEMO', 'ACTIVE')
     ON CONFLICT (id) DO UPDATE SET
       gidc_unit_id = EXCLUDED.gidc_unit_id,
       legal_name = EXCLUDED.legal_name,
       pan_encrypted = EXCLUDED.pan_encrypted,
       estate_code = EXCLUDED.estate_code,
       jurisdiction_code = EXCLUDED.jurisdiction_code,
       status = 'ACTIVE',
       updated_at = now()`,
    [unitId, gidcUnitId, encryptedPan],
  );
  await client.query(
    `INSERT INTO gidc_unit_masters (
       id, gidc_unit_id, name, estate_id, plot_no, jurisdiction_id,
       pan_encrypted, pan_fingerprint, constitution, registered_headcount,
       address, bank_account_masked, ifsc, authorised_signatory_name,
       authorised_signatory_mobile, authorised_signatory_email, status
     )
     VALUES (
       $1, $2, 'Demo Manufacturing Unit', $3, 'DEMO-PLOT-01', $4,
       $5, $6, 'PRIVATE_LIMITED', 24, 'Synthetic demo address',
       'XXXXXX0000', 'DEMO0000001', 'Demo Unit Signatory',
       '+15555550101', 'unit@admin.com', 'ACTIVE'
     )
     ON CONFLICT (id) DO UPDATE SET
       gidc_unit_id = EXCLUDED.gidc_unit_id,
       name = EXCLUDED.name,
       estate_id = EXCLUDED.estate_id,
       plot_no = EXCLUDED.plot_no,
       jurisdiction_id = EXCLUDED.jurisdiction_id,
       pan_encrypted = EXCLUDED.pan_encrypted,
       pan_fingerprint = EXCLUDED.pan_fingerprint,
       constitution = EXCLUDED.constitution,
       registered_headcount = EXCLUDED.registered_headcount,
       address = EXCLUDED.address,
       bank_account_masked = EXCLUDED.bank_account_masked,
       ifsc = EXCLUDED.ifsc,
       authorised_signatory_name = EXCLUDED.authorised_signatory_name,
       authorised_signatory_mobile = EXCLUDED.authorised_signatory_mobile,
       authorised_signatory_email = EXCLUDED.authorised_signatory_email,
       status = 'ACTIVE',
       updated_at = now()`,
    [
      unitMasterId,
      gidcUnitId,
      estateId,
      jurisdictionId,
      encryptedPan,
      panFingerprint,
    ],
  );

  const userIds = new Map();
  for (const user of demoUsers) {
    const matches = await client.query(
      `SELECT id, username, email
       FROM users
       WHERE lower(username) = lower($1) OR lower(email) = lower($1)`,
      [user.username],
    );
    if (
      matches.rows.length > 1 ||
      matches.rows.some(
        (row) =>
          String(row.username).toLowerCase() !== user.username ||
          String(row.email).toLowerCase() !== user.username,
      )
    ) {
      throw new Error(
        `A conflicting account already uses ${user.username}; refusing to overwrite it.`,
      );
    }

    const userId = matches.rows[0]?.id ?? user.id;
    userIds.set(user.username, userId);
    const passwordHash = await hashPasswordScrypt(password);
    await client.query(
      `INSERT INTO users (
         id, username, password_hash, full_name, email, mobile, designation,
         status, failed_login_attempts
       )
       VALUES ($1, $2, $3, $4, $2, $5, $6, 'ACTIVE', 0)
       ON CONFLICT (id) DO UPDATE SET
         username = EXCLUDED.username,
         password_hash = EXCLUDED.password_hash,
         full_name = EXCLUDED.full_name,
         email = EXCLUDED.email,
         mobile = EXCLUDED.mobile,
         designation = EXCLUDED.designation,
         status = 'ACTIVE',
         failed_login_attempts = 0,
         locked_until = NULL,
         updated_at = now()`,
      [
        userId,
        user.username,
        passwordHash,
        user.fullName,
        user.mobile,
        user.designation,
      ],
    );
  }

  for (const user of demoUsers) {
    const userId = userIds.get(user.username);
    const isUnit = user.role === 'UNIT';
    const roleGrantId = stableUuid(`role-grant:${user.username}`);
    await client.query(
      `UPDATE role_grants
       SET revoked_at = now(), revocation_reason = 'Replaced by demo seed'
       WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
      [userId, roleGrantId],
    );
    await client.query(
      `INSERT INTO role_grants (
         id, user_id, role, scope_type, scope_id, granted_by_user_id
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         role = EXCLUDED.role,
         scope_type = EXCLUDED.scope_type,
         scope_id = EXCLUDED.scope_id,
         granted_by_user_id = EXCLUDED.granted_by_user_id,
         valid_from = now(),
         valid_until = NULL,
         revoked_at = NULL`,
      [
        roleGrantId,
        userId,
        user.role,
        isUnit ? 'UNIT' : 'GLOBAL',
        isUnit ? unitId : null,
        userIds.get('sysadmin@admin.com'),
      ],
    );
  }

  const unitMembershipId = stableUuid('unit-membership:unit@admin.com');
  await client.query(
    `UPDATE unit_memberships
     SET revoked_at = now(), revocation_reason = 'Replaced by demo seed'
     WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
    [userIds.get(unitUser.username), unitMembershipId],
  );
  await client.query(
    `INSERT INTO unit_memberships (
       id, user_id, unit_id, sub_role, granted_by_user_id
     )
     VALUES ($1, $2, $3, 'SIGNATORY', $4)
     ON CONFLICT (id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       unit_id = EXCLUDED.unit_id,
       sub_role = EXCLUDED.sub_role,
       granted_by_user_id = EXCLUDED.granted_by_user_id,
       revoked_at = NULL`,
    [
      unitMembershipId,
      userIds.get(unitUser.username),
      unitId,
      userIds.get('sysadmin@admin.com'),
    ],
  );
  const associateAuthorisationId = stableUuid(
    'associate-authorisation:associate@admin.com',
  );
  await client.query(
    `UPDATE associate_authorisations
     SET status = 'REVOKED', revoked_at = now(), revoked_by_user_id = $2
     WHERE associate_user_id = $1 AND id <> $3 AND revoked_at IS NULL`,
    [
      userIds.get(associateUser.username),
      userIds.get('sysadmin@admin.com'),
      associateAuthorisationId,
    ],
  );
  await client.query(
    `INSERT INTO associate_authorisations (
       id, associate_user_id, unit_id, services, status, valid_from,
       valid_until, approved_by_user_id, approved_at
     )
     VALUES ($1, $2, $3, ARRAY['RETURNS', 'REGISTRATIONS'], 'ACTIVE', $4, $5, $6, $4)
     ON CONFLICT (id) DO UPDATE SET
       associate_user_id = EXCLUDED.associate_user_id,
       unit_id = EXCLUDED.unit_id,
       services = EXCLUDED.services,
       status = 'ACTIVE',
       valid_from = EXCLUDED.valid_from,
       valid_until = EXCLUDED.valid_until,
       approved_by_user_id = EXCLUDED.approved_by_user_id,
       approved_at = EXCLUDED.approved_at,
       revoked_by_user_id = NULL,
       revoked_at = NULL`,
    [
      associateAuthorisationId,
      userIds.get(associateUser.username),
      unitId,
      now,
      validUntil,
      userIds.get('sysadmin@admin.com'),
    ],
  );

  await client.query('COMMIT');
  transactionStarted = false;
  console.log(
    `Seeded ${demoUsers.length} synthetic demo accounts and one demo unit.`,
  );
} catch (error) {
  if (transactionStarted) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        'Demo account seeding failed and the transaction could not be rolled back.',
      );
    }
  }
  throw error;
} finally {
  if (connected) await client.end();
}
