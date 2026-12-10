import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { AuthPersistenceService } from './auth-persistence.service.js';
import {
  hashPasswordScrypt,
  verifyPasswordScrypt,
} from './auth-persistence.service.js';
import {
  associateAuthorisations,
  officerDelegations,
  schema,
  unitMemberships,
  units,
  users,
  roleGrants,
} from '../database/schema.js';

if (!process.env.TEST_DATABASE_URL && existsSync('.env'))
  process.loadEnvFile('.env');
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)(
  'AuthPersistenceService PostgreSQL integration',
  () => {
    let pool: Pool;
    let database: NodePgDatabase<typeof schema>;
    let authPersistence: AuthPersistenceService;
    const suffix = randomUUID();
    const userId = randomUUID();
    const unitId = randomUUID();
    const roleGrantId = randomUUID();
    const loginUserId = randomUUID();
    const loginGrantId = randomUUID();
    const associateUserId = randomUUID();
    const associateGrantId = randomUUID();
    const associateAuthorizationId = randomUUID();
    const delegatorUserId = randomUUID();
    const delegatorGrantId = randomUUID();
    const delegateUserId = randomUUID();
    const delegateGrantId = randomUUID();
    const delegationId = randomUUID();
    const invitedUserId = randomUUID();

    beforeAll(async () => {
      pool = new Pool({ connectionString: testDatabaseUrl });
      database = drizzle(pool, { schema });
      authPersistence = new AuthPersistenceService(database);

      await database.insert(users).values({
        id: userId,
        username: `auth-test-${suffix}`,
        fullName: 'Auth database test',
        email: `auth-test-${suffix}@example.test`,
        mobile: '+10000000000',
        designation: 'Test',
        status: 'ACTIVE',
        passwordHash: await hashPasswordScrypt('integration-password'),
      });
      await database.insert(units).values({
        id: unitId,
        gidcUnitId: `AUTH-TEST-${suffix}`,
        legalName: 'Auth database test unit',
        panEncrypted: 'test-ciphertext',
        estateCode: 'TEST',
        jurisdictionCode: 'TEST',
        status: 'ACTIVE',
      });
      await database.insert(users).values({
        id: invitedUserId,
        username: `invited-test-${suffix}`,
        fullName: 'Invited account test',
        email: `invited-test-${suffix}@example.test`,
        mobile: '+10000000005',
        designation: 'Test',
        status: 'INVITED',
      });
      await database.insert(roleGrants).values({
        id: roleGrantId,
        userId,
        role: 'UNIT',
        scopeType: 'UNIT',
        scopeId: unitId,
        grantedByUserId: userId,
      });
      await database.insert(users).values({
        id: loginUserId,
        username: `lockout-test-${suffix}`,
        fullName: 'Lockout database test',
        email: `lockout-test-${suffix}@example.test`,
        mobile: '+10000000004',
        designation: 'Test',
        status: 'ACTIVE',
        passwordHash: await hashPasswordScrypt('integration-password'),
      });
      await database.insert(roleGrants).values({
        id: loginGrantId,
        userId: loginUserId,
        role: 'UNIT',
        scopeType: 'UNIT',
        scopeId: unitId,
        grantedByUserId: loginUserId,
      });
      await database.insert(unitMemberships).values({
        userId,
        unitId,
        subRole: 'SIGNATORY',
        grantedByUserId: userId,
      });
      await database.insert(users).values([
        {
          id: associateUserId,
          username: `associate-test-${suffix}`,
          fullName: 'Associate database test',
          email: `associate-test-${suffix}@example.test`,
          mobile: '+10000000001',
          designation: 'Test',
          status: 'ACTIVE',
          passwordHash: 'non-credential-test-hash',
        },
        {
          id: delegatorUserId,
          username: `delegator-test-${suffix}`,
          fullName: 'Delegator database test',
          email: `delegator-test-${suffix}@example.test`,
          mobile: '+10000000002',
          designation: 'Test',
          status: 'ACTIVE',
          passwordHash: 'non-credential-test-hash',
        },
        {
          id: delegateUserId,
          username: `delegate-test-${suffix}`,
          fullName: 'Delegate database test',
          email: `delegate-test-${suffix}@example.test`,
          mobile: '+10000000003',
          designation: 'Test',
          status: 'ACTIVE',
          passwordHash: 'non-credential-test-hash',
        },
      ]);
      await database.insert(roleGrants).values([
        {
          id: associateGrantId,
          userId: associateUserId,
          role: 'ASSOCIATE',
          scopeType: 'GLOBAL',
          scopeId: null,
          grantedByUserId: associateUserId,
        },
        {
          id: delegatorGrantId,
          userId: delegatorUserId,
          role: 'PT_OFFICER',
          scopeType: 'JURISDICTION',
          scopeId: 'TEST',
          grantedByUserId: delegatorUserId,
        },
        {
          id: delegateGrantId,
          userId: delegateUserId,
          role: 'PT_OFFICER',
          scopeType: 'JURISDICTION',
          scopeId: 'TEST',
          grantedByUserId: delegateUserId,
        },
      ]);
      const now = new Date();
      await database.insert(associateAuthorisations).values({
        id: associateAuthorizationId,
        associateUserId,
        unitId,
        services: ['RETURN_PREPARATION'],
        status: 'ACTIVE',
        validFrom: new Date(now.getTime() - 60_000),
        validUntil: new Date(now.getTime() + 60_000),
        approvedByUserId: userId,
        approvedAt: now,
      });
      await database.insert(officerDelegations).values({
        id: delegationId,
        fromUserId: delegatorUserId,
        toUserId: delegateUserId,
        jurisdictionCode: 'TEST',
        validFrom: new Date(now.getTime() - 60_000),
        validUntil: new Date(now.getTime() + 60_000),
        reason: 'Database integration test',
      });
    });

    afterAll(async () => {
      if (!pool) return;
      const userIds = [
        userId,
        loginUserId,
        associateUserId,
        delegatorUserId,
        delegateUserId,
        invitedUserId,
      ];
      await pool.query(
        'DELETE FROM auth_credential_setup_tokens WHERE user_id = ANY($1::uuid[])',
        [userIds],
      );
      await pool.query(
        'DELETE FROM auth_otp_challenges WHERE user_id = ANY($1::uuid[])',
        [userIds],
      );
      await pool.query(
        'DELETE FROM auth_login_activities WHERE user_id = ANY($1::uuid[])',
        [userIds],
      );
      await pool.query(
        'DELETE FROM auth_sessions WHERE user_id = ANY($1::uuid[])',
        [userIds],
      );
      await pool.query('DELETE FROM officer_delegations WHERE id = $1', [
        delegationId,
      ]);
      await pool.query('DELETE FROM associate_authorisations WHERE id = $1', [
        associateAuthorizationId,
      ]);
      await pool.query('DELETE FROM unit_memberships WHERE user_id = $1', [
        userId,
      ]);
      await pool.query(
        'DELETE FROM role_grants WHERE user_id = ANY($1::uuid[])',
        [userIds],
      );
      await pool.query('DELETE FROM units WHERE id = $1', [unitId]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [
        userIds,
      ]);
      await pool.end();
    });

    it('activates an invited account once using a hashed expiring setup token', async () => {
      const { token, expiresAt } =
        await authPersistence.issueCredentialSetupToken(invitedUserId, userId);
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
      const [{ tokenHash }] = await pool
        .query(
          'SELECT token_hash AS "tokenHash" FROM auth_credential_setup_tokens WHERE user_id = $1',
          [invitedUserId],
        )
        .then((result) => result.rows);
      expect(tokenHash).not.toBe(token);

      await expect(
        authPersistence.activateAccountWithSetupToken(token, 'weak'),
      ).rejects.toThrow('Password must be 12-128 characters');
      await authPersistence.activateAccountWithSetupToken(
        token,
        'Secure-Setup-Password-123',
      );
      const [{ status, hasPassword }] = await pool
        .query(
          'SELECT status, password_hash IS NOT NULL AS "hasPassword" FROM users WHERE id = $1',
          [invitedUserId],
        )
        .then((result) => result.rows);
      expect(status).toBe('ACTIVE');
      expect(hasPassword).toBe(true);

      await expect(
        authPersistence.activateAccountWithSetupToken(
          token,
          'Another-Password-456',
        ),
      ).rejects.toThrow('invalid, expired, or already used');
    });

    it('creates provider-backed OTP challenges, consumes once, and issues a persisted session', async () => {
      const identity = await authPersistence.authenticatePassword(
        `AUTH-TEST-${suffix}`,
        'integration-password',
        '192.0.2.11',
      );
      expect(identity.id).toBe(userId);

      const challengeId = randomUUID();
      const persistedChallengeId = await authPersistence.createOtpChallenge(
        identity,
        challengeId,
        'provider-reference-test',
        new Date(Date.now() + 60_000),
        '192.0.2.11',
      );
      expect(persistedChallengeId).toBe(challengeId);
      expect(
        (await authPersistence.getPendingOtpChallenge(challengeId))
          ?.providerReference,
      ).toBe('provider-reference-test');

      const session = await authPersistence.completeOtpChallenge(
        challengeId,
        '192.0.2.11',
      );
      expect(
        await authPersistence.getPendingOtpChallenge(challengeId),
      ).toBeNull();
      expect(
        (await authPersistence.resolveSession(session.token))?.user.id,
      ).toBe(userId);

      const exhaustedChallengeId = randomUUID();
      await authPersistence.createOtpChallenge(
        identity,
        exhaustedChallengeId,
        'provider-reference-exhaustion-test',
        new Date(Date.now() + 60_000),
      );
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await authPersistence.recordOtpFailure(exhaustedChallengeId);
      }
      expect(
        await authPersistence.getPendingOtpChallenge(exhaustedChallengeId),
      ).toBeNull();
    });

    it('persists hashed bearer sessions and resolves role and unit scope from active database grants', async () => {
      const { token } = await authPersistence.createSession(
        userId,
        roleGrantId,
        '192.0.2.10',
      );
      const persisted = await authPersistence.resolveSession(token);
      const expectedTokenHash = createHash('sha256')
        .update(token)
        .digest('hex');
      const [{ tokenHash }] = await pool
        .query(
          'SELECT token_hash AS "tokenHash" FROM auth_sessions WHERE user_id = $1 AND token_hash = $2',
          [userId, expectedTokenHash],
        )
        .then((result) => result.rows);
      const [{ action }] = await pool
        .query(
          'SELECT action FROM auth_login_activities WHERE user_id = $1 ORDER BY occurred_at DESC LIMIT 1',
          [userId],
        )
        .then((result) => result.rows);

      expect(tokenHash).not.toBe(token);
      expect(persisted?.user.role).toBe('UNIT');
      expect(persisted?.authorisedUnitIds).toEqual([unitId]);
      expect(action).toBe('LOGIN_SUCCESS');

      await authPersistence.revokeSession(token, userId);
      expect(await authPersistence.resolveSession(token)).toBeNull();
      const [{ revokedAt }] = await pool
        .query(
          'SELECT revoked_at AS "revokedAt" FROM auth_sessions WHERE user_id = $1 AND token_hash = $2',
          [userId, expectedTokenHash],
        )
        .then((result) => result.rows);
      expect(revokedAt).toBeTruthy();
    });

    it('stops accepting a session immediately when its role grant is revoked', async () => {
      const { token } = await authPersistence.createSession(
        userId,
        roleGrantId,
      );
      await database
        .update(roleGrants)
        .set({ revokedAt: new Date() })
        .where(eq(roleGrants.id, roleGrantId));

      expect(await authPersistence.resolveSession(token)).toBeNull();
    });

    it('normalizes usernames and records failed attempts before applying database lockout', async () => {
      expect(
        await verifyPasswordScrypt(
          'integration-password',
          await hashPasswordScrypt('integration-password'),
        ),
      ).toBe(true);
      expect(
        await verifyPasswordScrypt(
          'incorrect-password',
          await hashPasswordScrypt('integration-password'),
        ),
      ).toBe(false);

      const identity = await authPersistence.authenticatePassword(
        `LOCKOUT-TEST-${suffix}`,
        'integration-password',
      );
      expect(identity.id).toBe(loginUserId);

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(
          authPersistence.authenticatePassword(
            `lockout-test-${suffix}`,
            'incorrect-password',
            '192.0.2.12',
          ),
        ).rejects.toThrow('Invalid user ID or password');
      }

      await expect(
        authPersistence.authenticatePassword(
          `lockout-test-${suffix}`,
          'integration-password',
        ),
      ).rejects.toThrow('Invalid user ID or password');
      const [{ attempts, lockedUntil }] = await pool
        .query(
          'SELECT failed_login_attempts AS attempts, locked_until AS "lockedUntil" FROM users WHERE id = $1',
          [loginUserId],
        )
        .then((result) => result.rows);
      expect(attempts).toBe(5);
      expect(lockedUntil).toBeTruthy();
      const [{ failedEvents }] = await pool
        .query(
          `SELECT count(*)::int AS "failedEvents" FROM auth_login_activities
           WHERE user_id = $1 AND action = 'LOGIN_FAILED'`,
          [loginUserId],
        )
        .then((result) => result.rows);
      expect(failedEvents).toBe(6);
    });

    it('resolves associate authorisations and officer delegations from active database records', async () => {
      const associateSession = await authPersistence.createSession(
        associateUserId,
        associateGrantId,
      );
      const associateContext = await authPersistence.resolveSession(
        associateSession.token,
      );
      expect(associateContext?.authorisedUnitIds).toEqual([unitId]);

      await database
        .update(associateAuthorisations)
        .set({ status: 'REVOKED', revokedAt: new Date() })
        .where(eq(associateAuthorisations.id, associateAuthorizationId));
      expect(
        (await authPersistence.resolveSession(associateSession.token))
          ?.authorisedUnitIds,
      ).toEqual([]);

      const officerSession = await authPersistence.createSession(
        delegateUserId,
        delegateGrantId,
      );
      expect(
        (await authPersistence.resolveSession(officerSession.token))
          ?.delegatedFromUserIds,
      ).toEqual([delegatorUserId]);

      await database
        .update(officerDelegations)
        .set({ endedAt: new Date() })
        .where(eq(officerDelegations.id, delegationId));
      expect(
        (await authPersistence.resolveSession(officerSession.token))
          ?.delegatedFromUserIds,
      ).toEqual([]);
    });
  },
);
