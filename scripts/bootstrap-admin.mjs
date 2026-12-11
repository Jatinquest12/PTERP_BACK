import { randomBytes, scrypt } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env');

const required = [
  'DATABASE_URL',
  'PTERP_BOOTSTRAP_ADMIN_USERNAME',
  'PTERP_BOOTSTRAP_ADMIN_PASSWORD',
  'PTERP_BOOTSTRAP_ADMIN_FULL_NAME',
  'PTERP_BOOTSTRAP_ADMIN_EMAIL',
  'PTERP_BOOTSTRAP_ADMIN_MOBILE',
];
const missing = required.filter((name) => !process.env[name]?.trim());
if (missing.length) {
  throw new Error(`Missing required bootstrap settings: ${missing.join(', ')}`);
}

const username = process.env.PTERP_BOOTSTRAP_ADMIN_USERNAME.trim();
const password = process.env.PTERP_BOOTSTRAP_ADMIN_PASSWORD;
const fullName = process.env.PTERP_BOOTSTRAP_ADMIN_FULL_NAME.trim();
const email = process.env.PTERP_BOOTSTRAP_ADMIN_EMAIL.trim().toLowerCase();
const mobile = process.env.PTERP_BOOTSTRAP_ADMIN_MOBILE.trim();
const designation =
  process.env.PTERP_BOOTSTRAP_ADMIN_DESIGNATION?.trim() ||
  'System Administrator';

if (!/^[A-Z0-9._-]{3,64}$/i.test(username)) {
  throw new Error('Bootstrap username must be 3-64 letters, digits, dots, _ or -.');
}
if (
  password.length < 12 ||
  password.length > 128 ||
  !/[a-z]/.test(password) ||
  !/[A-Z]/.test(password) ||
  !/[0-9]/.test(password) ||
  !/[^A-Za-z0-9]/.test(password)
) {
  throw new Error(
    'Bootstrap password must be 12-128 characters and contain lower-case, upper-case, numeric, and special characters.',
  );
}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new Error('Bootstrap email address is invalid.');
}
if (!fullName || !mobile) {
  throw new Error('Bootstrap full name and mobile are required.');
}

const scryptN = 16_384;
const scryptR = 8;
const scryptP = 1;
const salt = randomBytes(16);
const key = await new Promise((resolve, reject) => {
  scrypt(
    password,
    salt,
    64,
    {
      N: scryptN,
      r: scryptR,
      p: scryptP,
      maxmem: Math.max(32 * 1024 * 1024, 256 * scryptN * scryptR),
    },
    (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    },
  );
});
const passwordHash = `scrypt$${scryptN}$${scryptR}$${scryptP}$${salt.toString('hex')}$${key.toString('hex')}`;
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
let transactionStarted = false;

try {
  await client.connect();
  await client.query('BEGIN');
  transactionStarted = true;
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    ['pterp.bootstrap.system-admin'],
  );

  const { rows: activeAdmins } = await client.query(
    `SELECT users.id
       FROM users
       JOIN role_grants ON role_grants.user_id = users.id
      WHERE users.status = 'ACTIVE'
        AND role_grants.role = 'SYSTEM_ADMIN'
        AND role_grants.scope_type = 'GLOBAL'
        AND role_grants.scope_id IS NULL
        AND role_grants.revoked_at IS NULL
        AND role_grants.valid_from <= now()
        AND (role_grants.valid_until IS NULL OR role_grants.valid_until > now())
      LIMIT 1`,
  );
  if (activeAdmins.length) {
    throw new Error(
      'An active global System Admin already exists; bootstrap is a one-time operation.',
    );
  }

  const { rows: existingUsers } = await client.query(
    'SELECT id, email, status FROM users WHERE lower(username) = lower($1) LIMIT 1',
    [username],
  );

  let userId;
  if (existingUsers[0]) {
    const existing = existingUsers[0];
    if (
      existing.status !== 'INVITED' ||
      existing.email.toLowerCase() !== email
    ) {
      throw new Error(
        'The requested username already exists and is not a matching invited account.',
      );
    }

    const { rows: grants } = await client.query(
      `SELECT id
         FROM role_grants
        WHERE user_id = $1
          AND role = 'SYSTEM_ADMIN'
          AND scope_type = 'GLOBAL'
          AND scope_id IS NULL
          AND revoked_at IS NULL
          AND valid_from <= now()
          AND (valid_until IS NULL OR valid_until > now())
        LIMIT 1`,
      [existing.id],
    );
    if (!grants[0]) {
      throw new Error(
        'The invited account has no valid global System Admin role grant.',
      );
    }

    userId = existing.id;
    await client.query(
      `UPDATE users
          SET password_hash = $2,
              full_name = $3,
              designation = $4,
              mobile = $5,
              status = 'ACTIVE',
              failed_login_attempts = 0,
              locked_until = NULL,
              password_changed_at = now(),
              updated_at = now()
        WHERE id = $1`,
      [userId, passwordHash, fullName, designation, mobile],
    );
  } else {
    const { rows } = await client.query(
      `INSERT INTO users
        (username, password_hash, full_name, designation, email, mobile,
         status, password_changed_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', now(), now())
       RETURNING id`,
      [username, passwordHash, fullName, designation, email, mobile],
    );
    userId = rows[0].id;
    await client.query(
      `INSERT INTO role_grants
        (user_id, role, scope_type, scope_id, granted_by_user_id, valid_from)
       VALUES ($1, 'SYSTEM_ADMIN', 'GLOBAL', NULL, $1, now())`,
      [userId],
    );
  }

  await client.query('COMMIT');
  transactionStarted = false;
  console.log(
    `Initial global System Admin provisioned for ${username}. Remove the one-time bootstrap settings from the deployment environment.`,
  );
} catch (error) {
  if (transactionStarted) await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
