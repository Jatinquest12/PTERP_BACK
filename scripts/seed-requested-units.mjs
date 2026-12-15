import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashPasswordScrypt } from '../dist/auth/auth-persistence.service.js';
import { DEFAULT_UNIT_PERMISSIONS } from '../dist/common/rbac.js';
import {
  encryptPrivateValue,
  fingerprintPan,
} from '../dist/database/pan-crypto.js';

if (existsSync('.env')) process.loadEnvFile('.env');
if (existsSync('backend/.env')) process.loadEnvFile('backend/.env');

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

const deployment =
  process.env.PTERP_DEPLOYMENT_ENV ?? process.env.NODE_ENV ?? 'development';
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
    'Seeding requires development/test/staging with DEMO_MODE=true (or PTERP_DEMO_AUTH_ENABLED=true and PTERP_SIMULATION_MODE=true).',
  );
}

const databaseUrl = requiredEnv('DATABASE_URL');
const encryptionKey = requiredEnv('PTERP_PAN_ENCRYPTION_KEY');
const password = (
  process.env.PTERP_UNIT_ADMIN_PASSWORD ??
  process.env.PTERP_DEMO_UNIT_PASSWORD ??
  ''
).trim();

if (
  password.length < 8 ||
  password.length > 128 ||
  !/[a-z]/.test(password) ||
  !/[A-Z]/.test(password) ||
  !/[0-9]/.test(password)
) {
  throw new Error(
    'PTERP_UNIT_ADMIN_PASSWORD (or PTERP_DEMO_UNIT_PASSWORD) must be 8-128 characters with upper-case, lower-case, and numeric characters.',
  );
}
if (!encryptionKey) {
  throw new Error('PTERP_PAN_ENCRYPTION_KEY is required.');
}

const REQUESTED_UNITS = [
  {
    gidcUnitId: 'XYZ-INDUSTRIES',
    name: 'XYZ Industries',
    estateId: 'EST-SND2',
    estateCode: 'SND-II',
    jurisdictionId: 'JUR-AHD',
    jurisdictionCode: 'AHD-W',
    plotNo: 'Plot X-10, Phase II',
    pan: 'AABCX1001A',
    constitution: 'PRIVATE_LIMITED',
    address: 'Plot X-10, Sanand-II GIDC Industrial Estate, Ahmedabad - 382110',
    bankAccountMasked: 'XXXXXX1001',
    ifsc: 'SBIN0001001',
    adminEmail: 'admin@xyz.com',
    adminName: 'XYZ Industries Administrator',
    mobile: '9825010001',
  },
  {
    gidcUnitId: 'YADAV-CONSTRUCTION',
    name: 'Yadav Construction',
    estateId: 'EST-ANK',
    estateCode: 'ANK',
    jurisdictionId: 'JUR-BHR',
    jurisdictionCode: 'BHR-S',
    plotNo: 'AT.MAUVANA TA.RAPAR',
    pan: 'AABCY1002B',
    constitution: 'PROPRIETORSHIP',
    address: 'AT.MAUVANA TA.RAPAR DI.KUTCH, Gujarat - 370165',
    bankAccountMasked: 'XXXXXX1002',
    ifsc: 'SBIN0001002',
    adminEmail: 'yadav@admin.com',
    adminName: 'Yadav Construction Administrator',
    mobile: '9825010002',
  },
  {
    gidcUnitId: 'JADEQUEST-CONSULTING',
    name: 'Jadequest Consulting',
    estateId: 'EST-SND2',
    estateCode: 'SND-II',
    jurisdictionId: 'JUR-AHD',
    jurisdictionCode: 'AHD-W',
    plotNo: 'Plot C-101, Phase II',
    pan: 'AABCJ1101K',
    constitution: 'LLP',
    address: 'Plot C-101, Sanand-II GIDC Industrial Estate, Ahmedabad - 382110',
    bankAccountMasked: 'XXXXXX1101',
    ifsc: 'HDFC0001101',
    adminEmail: 'admin@jadequestconsulting.com',
    adminName: 'Jadequest Consulting Administrator',
    mobile: '9825011101',
  },
  {
    gidcUnitId: 'JAXMART-GLOBAL',
    name: 'Jaxmart Global',
    estateId: 'EST-VTV',
    estateCode: 'VTV',
    jurisdictionId: 'JUR-AHD',
    jurisdictionCode: 'AHD-W',
    plotNo: 'Plot 204, Phase IV',
    pan: 'AABCJ2202M',
    constitution: 'PRIVATE_LIMITED',
    address: 'Plot 204, Phase IV, GIDC Vatva, Ahmedabad - 382445',
    bankAccountMasked: 'XXXXXX2202',
    ifsc: 'ICIC0002202',
    adminEmail: 'admin@jaxmartglobal.com',
    adminName: 'Jaxmart Global Administrator',
    mobile: '9825022202',
  },
  {
    gidcUnitId: 'APEX-ENGINEERING',
    name: 'Apex Engineering',
    estateId: 'EST-ANK',
    estateCode: 'ANK',
    jurisdictionId: 'JUR-BHR',
    jurisdictionCode: 'BHR-S',
    plotNo: 'Plot 308, Engineering Zone',
    pan: 'AABCA3303P',
    constitution: 'PARTNERSHIP',
    address: 'Plot 308, GIDC Estate Ankleshwar, Bharuch - 393002',
    bankAccountMasked: 'XXXXXX3303',
    ifsc: 'SBIN0003303',
    adminEmail: 'admin@apexengineering.com',
    adminName: 'Apex Engineering Administrator',
    mobile: '9825033303',
  },
  {
    gidcUnitId: 'NESTFAB-ENGINEERING',
    name: 'Nestfab Engineering',
    estateId: 'EST-VAP',
    estateCode: 'VAP',
    jurisdictionId: 'JUR-VAP',
    jurisdictionCode: 'VAP-S',
    plotNo: 'Plot 412, Phase III',
    pan: 'AABCN4404R',
    constitution: 'PRIVATE_LIMITED',
    address: 'Plot 412, Phase III, GIDC Vapi, Valsad - 396195',
    bankAccountMasked: 'XXXXXX4404',
    ifsc: 'BARB0VAPI04',
    adminEmail: 'admin@nestfabengineering.com',
    adminName: 'Nestfab Engineering Administrator',
    mobile: '9825044404',
  },
];

const passwordHash = await hashPasswordScrypt(password);
const unitAdminPermissions = [...DEFAULT_UNIT_PERMISSIONS.UNIT_ADMIN];
const { Client } = pg;
const client = new Client({ connectionString: databaseUrl });

try {
  await client.connect();

  for (const unit of REQUESTED_UNITS) {
    let transactionStarted = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;

      const existing = await client.query(
        `SELECT id, gidc_unit_id, name, status
           FROM gidc_unit_masters
          WHERE lower(gidc_unit_id) = lower($1) OR lower(name) = lower($2)
          LIMIT 1`,
        [unit.gidcUnitId, unit.name],
      );

      if (existing.rowCount > 0) {
        const row = existing.rows[0];
        await client.query('COMMIT');
        transactionStarted = false;
        console.log(
          `[SKIP] ${row.name} (${row.gidc_unit_id}, status=${row.status}) already registered.`,
        );
        continue;
      }

      const emailDup = await client.query(
        `SELECT id, username FROM users WHERE lower(email) = lower($1) OR lower(username) = lower($1) LIMIT 1`,
        [unit.adminEmail],
      );
      if (emailDup.rowCount > 0) {
        throw new Error(
          `Admin email ${unit.adminEmail} already exists on user ${emailDup.rows[0].username}`,
        );
      }

      const unitId = randomUUID();
      const userId = randomUUID();
      const now = new Date();
      const regDate = now.toISOString().slice(0, 10);
      const panEnc = encryptPrivateValue(unit.pan);
      const panFp = fingerprintPan(unit.pan);

      await client.query(
        `INSERT INTO units
           (id, gidc_unit_id, legal_name, pan_encrypted, estate_code,
            jurisdiction_code, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $7)`,
        [
          unitId,
          unit.gidcUnitId,
          unit.name,
          panEnc,
          unit.estateCode,
          unit.jurisdictionCode,
          now,
        ],
      );

      await client.query(
        `INSERT INTO gidc_unit_masters
           (id, gidc_unit_id, name, estate_id, plot_no, jurisdiction_id,
            pan_encrypted, pan_fingerprint, constitution, registration_date,
            registered_headcount, address, bank_account_masked, ifsc,
            authorised_signatory_name, authorised_signatory_mobile,
            authorised_signatory_email, verified_first_login, status,
            registration_mode, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $12, $13,
                 $14, $15, $16, true, 'ACTIVE', 'GIDC', $17)`,
        [
          unitId,
          unit.gidcUnitId,
          unit.name,
          unit.estateId,
          unit.plotNo,
          unit.jurisdictionId,
          panEnc,
          panFp,
          unit.constitution,
          regDate,
          unit.address,
          unit.bankAccountMasked,
          unit.ifsc,
          unit.adminName,
          unit.mobile,
          unit.adminEmail,
          now,
        ],
      );

      await client.query(
        `INSERT INTO users
           (id, username, password_hash, full_name, email, mobile,
            designation, status, failed_login_attempts, created_at, updated_at,
            password_changed_at)
         VALUES ($1, $2, $3, $4, $2, $5, 'Unit Administrator', 'ACTIVE', 0, $6, $6, $6)`,
        [userId, unit.adminEmail, passwordHash, unit.adminName, unit.mobile, now],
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
           (user_id, unit_id, sub_role, department, permissions,
            granted_by_user_id, granted_at)
         VALUES ($1, $2, 'UNIT_ADMIN', 'ADMIN', $3::text[], $1, $4)`,
        [userId, unitId, unitAdminPermissions, now],
      );

      await client.query('COMMIT');
      transactionStarted = false;
      console.log(
        `[CREATED] ${unit.name} (${unit.gidcUnitId}) -> Admin: ${unit.adminEmail}`,
      );
    } catch (error) {
      if (transactionStarted) await client.query('ROLLBACK');
      throw error;
    }
  }
} finally {
  await client.end();
}
