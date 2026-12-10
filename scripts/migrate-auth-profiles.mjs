import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

const { Client } = pg;
if (existsSync('.env')) process.loadEnvFile('.env');
const databaseUrl = process.env.DATABASE_URL;
const encryptionKey = process.env.PTERP_PAN_ENCRYPTION_KEY;

if (!databaseUrl) throw new Error('DATABASE_URL is required.');
if (!encryptionKey)
  throw new Error(
    'PTERP_PAN_ENCRYPTION_KEY is required to encrypt legacy unit PANs.',
  );

const key = Buffer.from(encryptionKey, 'base64');
if (key.length !== 32) {
  throw new Error(
    'PTERP_PAN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
  );
}

function stableUuid(value) {
  const bytes = createHash('sha256')
    .update(`pterp-auth-v1:${value}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function encryptPan(pan) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(pan, 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${encrypted.toString('base64')}`;
}

function timestamp(value, fallback = new Date()) {
  return value ? new Date(value) : fallback;
}

function startOfDay(value) {
  return new Date(`${value}T00:00:00.000Z`);
}

function endOfDay(value) {
  return new Date(`${value}T23:59:59.999Z`);
}

const sourcePath = resolve(process.cwd(), 'data', 'pterp-db.json');
const legacy = JSON.parse(await readFile(sourcePath, 'utf8'));
const client = new Client({ connectionString: databaseUrl });
const userIds = new Map(
  (legacy.users ?? []).map((user) => [user.id, stableUuid(`user:${user.id}`)]),
);
const unitIds = new Map(
  (legacy.units ?? []).map((unit) => [unit.id, stableUuid(`unit:${unit.id}`)]),
);
const jurisdictionById = new Map(
  (legacy.jurisdictions ?? []).map((item) => [item.id, item.code ?? item.id]),
);
const estateById = new Map(
  (legacy.estates ?? []).map((item) => [item.id, item.code ?? item.id]),
);

try {
  await client.connect();
  await client.query('BEGIN');

  for (const unit of legacy.units ?? []) {
    const pan = typeof unit.pan === 'string' ? unit.pan.trim() : '';
    if (!pan)
      throw new Error(
        `Unit ${unit.id} has no PAN; refusing to import incomplete unit identity.`,
      );
    await client.query(
      `INSERT INTO units (id, gidc_unit_id, legal_name, pan_encrypted, estate_code, jurisdiction_code, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        unitIds.get(unit.id),
        unit.gidcUnitId,
        unit.name,
        encryptPan(pan),
        estateById.get(unit.estateId) ?? unit.estateId ?? 'UNKNOWN',
        jurisdictionById.get(unit.jurisdictionId) ??
          unit.jurisdictionId ??
          'UNKNOWN',
        unit.status === 'SURRENDERED' || unit.status === 'CANCELLED'
          ? unit.status
          : unit.status === 'ACTIVE'
            ? 'ACTIVE'
            : 'PENDING_VERIFICATION',
      ],
    );
  }

  for (const user of legacy.users ?? []) {
    const id = userIds.get(user.id);
    if (
      !id ||
      !user.username ||
      !user.email ||
      !user.mobile ||
      !user.fullName
    ) {
      throw new Error(
        `Legacy user ${user.id ?? '(unknown)'} is missing required profile fields.`,
      );
    }
    await client.query(
      `INSERT INTO users (id, username, full_name, email, mobile, designation, status, failed_login_attempts, last_login_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'INVITED', 0, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        user.username,
        user.fullName,
        user.email,
        user.mobile,
        user.designation ?? '',
        timestamp(user.lastLoginAt, null),
        timestamp(user.createdAt),
      ],
    );

    const roleScope =
      user.role === 'UNIT'
        ? ['UNIT', unitIds.get(user.unitId)]
        : user.jurisdictionId
          ? [
              'JURISDICTION',
              jurisdictionById.get(user.jurisdictionId) ?? user.jurisdictionId,
            ]
          : ['GLOBAL', null];
    if (!roleScope[1] && roleScope[0] !== 'GLOBAL') {
      throw new Error(`User ${user.id} has a missing or unmapped role scope.`);
    }

    await client.query(
      `INSERT INTO role_grants (id, user_id, role, scope_type, scope_id, granted_by_user_id, granted_at, valid_from)
       VALUES ($1, $2, $3, $4, $5, $2, $6, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        stableUuid(
          `role:${user.id}:${user.role}:${roleScope[0]}:${roleScope[1] ?? ''}`,
        ),
        id,
        user.role,
        roleScope[0],
        roleScope[1],
        timestamp(user.createdAt),
      ],
    );

    if (user.role === 'UNIT' && unitIds.has(user.unitId)) {
      await client.query(
        `INSERT INTO unit_memberships (id, user_id, unit_id, sub_role, granted_by_user_id, granted_at)
         VALUES ($1, $2, $3, $4, $2, $5)
         ON CONFLICT (id) DO NOTHING`,
        [
          stableUuid(`membership:${user.id}:${user.unitId}`),
          id,
          unitIds.get(user.unitId),
          user.subRole ?? 'SIGNATORY',
          timestamp(user.createdAt),
        ],
      );
    }
  }

  for (const authorization of legacy.associateAuthorisations ?? []) {
    const associateUserId = userIds.get(authorization.associateUserId);
    const unitId = unitIds.get(authorization.unitId);
    if (!associateUserId || !unitId) {
      throw new Error(
        `Associate authorisation ${authorization.id} references an unknown user or unit.`,
      );
    }
    const approvedByUserId = userIds.get(authorization.approvedBy) ?? null;
    const approvedAt = timestamp(authorization.approvedAt, null);
    const status =
      authorization.status === 'ACTIVE' && (!approvedByUserId || !approvedAt)
        ? 'PENDING'
        : (authorization.status ?? 'PENDING');
    await client.query(
      `INSERT INTO associate_authorisations (id, associate_user_id, unit_id, services, status, valid_from, valid_until,
        approved_by_user_id, approved_at, revoked_by_user_id, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO NOTHING`,
      [
        stableUuid(`authorization:${authorization.id}`),
        associateUserId,
        unitId,
        authorization.services ?? [],
        status,
        startOfDay(authorization.validFrom),
        endOfDay(authorization.validTo),
        approvedByUserId,
        approvedAt,
        userIds.get(authorization.revokedBy) ?? null,
        timestamp(authorization.revokedAt, null),
        timestamp(authorization.createdAt),
      ],
    );
  }

  for (const delegation of legacy.officerDelegations ?? []) {
    const fromUserId = userIds.get(delegation.fromUserId);
    const toUserId = userIds.get(delegation.toUserId);
    if (!fromUserId || !toUserId) {
      throw new Error(
        `Officer delegation ${delegation.id} references an unknown user.`,
      );
    }
    await client.query(
      `INSERT INTO officer_delegations (id, from_user_id, to_user_id, jurisdiction_code, valid_from, valid_until, reason, created_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        stableUuid(`delegation:${delegation.id}`),
        fromUserId,
        toUserId,
        jurisdictionById.get(delegation.jurisdictionId) ??
          delegation.jurisdictionId ??
          'UNKNOWN',
        startOfDay(delegation.validFrom),
        endOfDay(delegation.validTo),
        delegation.reason ?? 'Legacy delegation',
        timestamp(delegation.createdAt),
        delegation.status === 'ENDED'
          ? timestamp(delegation.endedAt ?? delegation.createdAt)
          : null,
      ],
    );
  }

  for (const activity of legacy.loginActivities ?? []) {
    const userId = userIds.get(activity.userId);
    if (!userId)
      throw new Error(
        `Login activity ${activity.id} references an unknown user.`,
      );
    await client.query(
      `INSERT INTO auth_login_activities (id, user_id, username, role, action, ip_address, occurred_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        stableUuid(`login-activity:${activity.id}`),
        userId,
        activity.username,
        activity.role,
        activity.action,
        activity.ipAddress ?? 'unknown',
        timestamp(activity.timestamp),
        activity.details ?? '',
      ],
    );
  }

  await client.query('COMMIT');
  console.log(
    `Imported ${legacy.users?.length ?? 0} invited user profiles and their roles, memberships, authorisations, delegations, and login history.`,
  );
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
