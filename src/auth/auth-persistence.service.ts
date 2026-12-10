import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, gt, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { StakeholderRole, UserAccount } from '../common/types.js';
import {
  associateAuthorisations,
  authLoginActivities,
  authCredentialSetupTokens,
  authOtpChallenges,
  authSessions,
  officerDelegations,
  roleGrants,
  schema,
  units,
  unitMemberships,
  users,
} from '../database/schema.js';

const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;

export interface AuthLoginIdentity {
  id: string;
  username: string;
  fullName: string;
  mobile: string;
  role: StakeholderRole;
  roleGrantId: string;
}

function derivePasswordKey(
  password: string,
  salt: Buffer,
  length: number,
  N: number,
  r: number,
  p: number,
): Promise<Buffer> {
  const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
  return new Promise((resolve, reject) => {
    scrypt(password, salt, length, { N, r, p, maxmem }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPasswordScrypt(
  password: string,
  salt = randomBytes(16),
): Promise<string> {
  if (!password) throw new Error('Password must not be empty.');
  const derived = await derivePasswordKey(
    password,
    salt,
    SCRYPT_KEY_BYTES,
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
  );
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPasswordScrypt(
  password: string,
  encoded: string | null,
): Promise<boolean> {
  if (!encoded || !password) return false;
  const [algorithm, nText, rText, pText, saltHex, keyHex, extra] =
    encoded.split('$');
  if (algorithm !== 'scrypt' || extra !== undefined) return false;
  const N = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  if (
    !Number.isSafeInteger(N) ||
    N < 16_384 ||
    N > 131_072 ||
    (N & (N - 1)) !== 0 ||
    !Number.isSafeInteger(r) ||
    r < 1 ||
    r > 16 ||
    !Number.isSafeInteger(p) ||
    p < 1 ||
    p > 4 ||
    !/^[a-f0-9]{32,128}$/i.test(saltHex ?? '') ||
    !/^[a-f0-9]{128}$/i.test(keyHex ?? '')
  ) {
    return false;
  }
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await derivePasswordKey(
    password,
    salt,
    expected.length,
    N,
    r,
    p,
  );
  return timingSafeEqual(actual, expected);
}

export interface PersistedAuthContext {
  user: UserAccount;
  roleGrantId: string;
  scopeType: string;
  scopeId: string | null;
  authorisedUnitIds: string[];
  delegatedFromUserIds: string[];
}

@Injectable()
export class AuthPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async issueCredentialSetupToken(
    userId: string,
    createdByUserId: string,
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    await this.database.transaction(async (tx) => {
      const [target] = await tx
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      if (!target) throw new UnauthorizedException('Account not found.');
      if (target.status === 'DISABLED') {
        throw new UnauthorizedException(
          'Disabled accounts cannot be provisioned.',
        );
      }
      await tx
        .update(authCredentialSetupTokens)
        .set({ consumedAt: now })
        .where(
          and(
            eq(authCredentialSetupTokens.userId, userId),
            isNull(authCredentialSetupTokens.consumedAt),
          ),
        );
      await tx.insert(authCredentialSetupTokens).values({
        userId,
        tokenHash,
        createdByUserId,
        expiresAt,
      });
    });
    return { token, expiresAt };
  }

  async activateAccountWithSetupToken(
    rawToken: string,
    newPassword: string,
  ): Promise<void> {
    if (!rawToken || rawToken.length > 128) {
      throw new UnauthorizedException(
        'Credential setup token is invalid or expired.',
      );
    }
    if (
      typeof newPassword !== 'string' ||
      newPassword.length < 12 ||
      newPassword.length > 128 ||
      !/[a-z]/.test(newPassword) ||
      !/[A-Z]/.test(newPassword) ||
      !/[0-9]/.test(newPassword) ||
      !/[^A-Za-z0-9]/.test(newPassword)
    ) {
      throw new BadRequestException(
        'Password must be 12-128 characters and include lower-case, upper-case, numeric, and special characters.',
      );
    }

    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const passwordHash = await hashPasswordScrypt(newPassword);
    await this.database.transaction(async (tx) => {
      const [challenge] = await tx
        .update(authCredentialSetupTokens)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(authCredentialSetupTokens.tokenHash, tokenHash),
            isNull(authCredentialSetupTokens.consumedAt),
            gt(authCredentialSetupTokens.expiresAt, new Date()),
          ),
        )
        .returning({ userId: authCredentialSetupTokens.userId });
      if (!challenge) {
        throw new UnauthorizedException(
          'Credential setup token is invalid, expired, or already used.',
        );
      }
      const [updated] = await tx
        .update(users)
        .set({
          passwordHash,
          status: 'ACTIVE',
          failedLoginAttempts: 0,
          lockedUntil: null,
          passwordChangedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(users.id, challenge.userId),
            or(
              eq(users.status, 'INVITED'),
              eq(users.status, 'ACTIVE'),
              eq(users.status, 'LOCKED'),
            ),
          ),
        )
        .returning({ id: users.id });
      if (!updated) {
        throw new UnauthorizedException(
          'Account cannot be activated with this credential setup token.',
        );
      }
      await tx
        .update(authSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(authSessions.userId, challenge.userId),
            isNull(authSessions.revokedAt),
          ),
        );
    });
  }

  async authenticatePassword(
    username: string,
    password: string,
    ipAddress = 'unknown',
  ): Promise<AuthLoginIdentity> {
    const normalizedUsername = username.trim().toLowerCase();
    if (!normalizedUsername || !password || password.length > 1024) {
      throw new UnauthorizedException('Invalid user ID or password');
    }

    const [account] = await this.database
      .select({
        id: users.id,
        username: users.username,
        fullName: users.fullName,
        mobile: users.mobile,
        status: users.status,
        passwordHash: users.passwordHash,
        failedLoginAttempts: users.failedLoginAttempts,
        lockedUntil: users.lockedUntil,
      })
      .from(users)
      .where(sql`lower(${users.username}) = ${normalizedUsername}`)
      .limit(1);
    if (!account) {
      throw new UnauthorizedException('Invalid user ID or password');
    }

    const now = new Date();
    const [grant] = await this.database
      .select({
        id: roleGrants.id,
        role: roleGrants.role,
      })
      .from(roleGrants)
      .where(
        and(
          eq(roleGrants.userId, account.id),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
        ),
      )
      .limit(1);

    if (
      account.status !== 'ACTIVE' ||
      !grant ||
      !account.passwordHash ||
      (account.lockedUntil && account.lockedUntil > now)
    ) {
      if (
        account.status === 'ACTIVE' &&
        grant &&
        account.lockedUntil &&
        account.lockedUntil > now
      ) {
        await this.recordLoginActivity(
          account.id,
          account.username,
          grant.role,
          'LOGIN_FAILED',
          ipAddress,
          'Login rejected during account lockout',
        );
      }
      throw new UnauthorizedException('Invalid user ID or password');
    }

    if (account.lockedUntil && account.lockedUntil <= now) {
      await this.database
        .update(users)
        .set({ failedLoginAttempts: 0, lockedUntil: null, updatedAt: now })
        .where(eq(users.id, account.id));
    }

    const matches = await verifyPasswordScrypt(password, account.passwordHash);
    if (!matches) {
      await this.database.transaction(async (tx) => {
        await tx
          .update(users)
          .set({
            failedLoginAttempts: sql`${users.failedLoginAttempts} + 1`,
            lockedUntil: sql`CASE
              WHEN ${users.failedLoginAttempts} + 1 >= ${MAX_FAILED_ATTEMPTS}
                THEN now() + (${LOCKOUT_MS} * interval '1 millisecond')
              ELSE ${users.lockedUntil}
            END`,
            updatedAt: now,
          })
          .where(eq(users.id, account.id));
        await tx.insert(authLoginActivities).values({
          userId: account.id,
          username: account.username,
          role: grant.role,
          action: 'LOGIN_FAILED',
          ipAddress: ipAddress.slice(0, 128),
          details: 'Invalid password',
        });
      });
      throw new UnauthorizedException('Invalid user ID or password');
    }

    await this.database
      .update(users)
      .set({ failedLoginAttempts: 0, lockedUntil: null, updatedAt: now })
      .where(eq(users.id, account.id));

    return {
      id: account.id,
      username: account.username,
      fullName: account.fullName,
      mobile: account.mobile,
      role: grant.role,
      roleGrantId: grant.id,
    };
  }

  async createOtpChallenge(
    identity: AuthLoginIdentity,
    challengeId: string,
    providerReference: string,
    expiresAt: Date,
    ipAddress = 'unknown',
  ): Promise<string> {
    const now = new Date();
    if (
      !providerReference.trim() ||
      expiresAt <= now ||
      expiresAt.getTime() > now.getTime() + 10 * 60 * 1000
    ) {
      throw new Error('OTP provider returned an invalid challenge.');
    }
    const [activeGrant] = await this.database
      .select({ id: roleGrants.id })
      .from(roleGrants)
      .innerJoin(users, eq(users.id, roleGrants.userId))
      .where(
        and(
          eq(roleGrants.id, identity.roleGrantId),
          eq(roleGrants.userId, identity.id),
          eq(users.status, 'ACTIVE'),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
          or(isNull(users.lockedUntil), lte(users.lockedUntil, now)),
        ),
      )
      .limit(1);
    if (!activeGrant) {
      throw new UnauthorizedException(
        'Authentication account is no longer active',
      );
    }

    const [challenge] = await this.database
      .insert(authOtpChallenges)
      .values({
        id: challengeId,
        userId: identity.id,
        roleGrantId: identity.roleGrantId,
        providerReference,
        expiresAt,
      })
      .returning({ id: authOtpChallenges.id });
    await this.recordLoginActivity(
      identity.id,
      identity.username,
      identity.role,
      'LOGIN_OTP_SENT',
      ipAddress,
      `OTP dispatched to ${identity.mobile.slice(0, 2)}XXXXXX${identity.mobile.slice(-2)}`,
    );
    return challenge.id;
  }

  async getPendingOtpChallenge(challengeId: string) {
    const [challenge] = await this.database
      .select({
        id: authOtpChallenges.id,
        providerReference: authOtpChallenges.providerReference,
        userId: users.id,
        username: users.username,
        fullName: users.fullName,
        mobile: users.mobile,
        role: roleGrants.role,
        roleGrantId: roleGrants.id,
      })
      .from(authOtpChallenges)
      .innerJoin(users, eq(users.id, authOtpChallenges.userId))
      .innerJoin(roleGrants, eq(roleGrants.id, authOtpChallenges.roleGrantId))
      .where(
        and(
          eq(authOtpChallenges.id, challengeId),
          isNull(authOtpChallenges.consumedAt),
          gt(authOtpChallenges.expiresAt, new Date()),
          sql`${authOtpChallenges.verificationAttempts} < ${MAX_FAILED_ATTEMPTS}`,
          eq(users.status, 'ACTIVE'),
          or(isNull(users.lockedUntil), lte(users.lockedUntil, new Date())),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, new Date()),
          or(
            isNull(roleGrants.validUntil),
            gte(roleGrants.validUntil, new Date()),
          ),
        ),
      )
      .limit(1);
    return challenge ?? null;
  }

  async recordOtpFailure(
    challengeId: string,
    ipAddress = 'unknown',
  ): Promise<void> {
    const now = new Date();
    await this.database.transaction(async (tx) => {
      const [challenge] = await tx
        .update(authOtpChallenges)
        .set({
          verificationAttempts: sql`${authOtpChallenges.verificationAttempts} + 1`,
          consumedAt: sql`CASE
            WHEN ${authOtpChallenges.verificationAttempts} + 1 >= ${MAX_FAILED_ATTEMPTS}
              THEN ${now}
            ELSE ${authOtpChallenges.consumedAt}
          END`,
        })
        .where(
          and(
            eq(authOtpChallenges.id, challengeId),
            isNull(authOtpChallenges.consumedAt),
            gt(authOtpChallenges.expiresAt, now),
            sql`${authOtpChallenges.verificationAttempts} < ${MAX_FAILED_ATTEMPTS}`,
          ),
        )
        .returning({
          userId: authOtpChallenges.userId,
          roleGrantId: authOtpChallenges.roleGrantId,
        });
      if (!challenge) return;
      const [account] = await tx
        .select({
          username: users.username,
          role: roleGrants.role,
        })
        .from(users)
        .innerJoin(roleGrants, eq(roleGrants.userId, users.id))
        .where(
          and(
            eq(users.id, challenge.userId),
            eq(roleGrants.id, challenge.roleGrantId),
          ),
        )
        .limit(1);
      if (!account) return;
      await tx.insert(authLoginActivities).values({
        userId: challenge.userId,
        username: account.username,
        role: account.role,
        action: 'LOGIN_FAILED',
        ipAddress: ipAddress.slice(0, 128),
        details: 'Provider rejected OTP verification',
      });
    });
  }

  async completeOtpChallenge(challengeId: string, ipAddress = 'unknown') {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS);

    const sessionUserId = await this.database.transaction(async (tx) => {
      const [challenge] = await tx
        .update(authOtpChallenges)
        .set({ consumedAt: now })
        .where(
          and(
            eq(authOtpChallenges.id, challengeId),
            isNull(authOtpChallenges.consumedAt),
            gt(authOtpChallenges.expiresAt, now),
          ),
        )
        .returning({
          userId: authOtpChallenges.userId,
          roleGrantId: authOtpChallenges.roleGrantId,
        });
      if (!challenge) {
        throw new UnauthorizedException('OTP challenge expired or invalid');
      }

      const [active] = await tx
        .select({
          username: users.username,
          role: roleGrants.role,
        })
        .from(roleGrants)
        .innerJoin(users, eq(users.id, roleGrants.userId))
        .where(
          and(
            eq(roleGrants.id, challenge.roleGrantId),
            eq(roleGrants.userId, challenge.userId),
            eq(users.status, 'ACTIVE'),
            or(isNull(users.lockedUntil), lte(users.lockedUntil, now)),
            isNull(roleGrants.revokedAt),
            lte(roleGrants.validFrom, now),
            or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
          ),
        )
        .limit(1);
      if (!active) {
        throw new UnauthorizedException(
          'Authentication account is no longer active',
        );
      }

      await tx.insert(authSessions).values({
        userId: challenge.userId,
        roleGrantId: challenge.roleGrantId,
        tokenHash,
        expiresAt,
      });
      await tx.insert(authLoginActivities).values({
        userId: challenge.userId,
        username: active.username,
        role: active.role,
        action: 'LOGIN_SUCCESS',
        ipAddress: ipAddress.slice(0, 128),
        details: 'Authenticated via password and provider-verified OTP',
      });
      await tx
        .update(users)
        .set({ lastLoginAt: now, updatedAt: now })
        .where(eq(users.id, challenge.userId));
      return challenge.userId;
    });

    return { token, expiresAt, userId: sessionUserId };
  }

  async recordLoginActivity(
    userId: string,
    username: string,
    role: StakeholderRole,
    action: 'LOGIN_OTP_SENT' | 'LOGIN_FAILED',
    ipAddress: string,
    details: string,
  ): Promise<void> {
    await this.database.insert(authLoginActivities).values({
      userId,
      username,
      role,
      action,
      ipAddress: ipAddress.slice(0, 128),
      details,
    });
  }

  async createSession(
    userId: string,
    roleGrantId: string,
    ipAddress = 'unknown',
  ): Promise<{ token: string; expiresAt: Date }> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS);
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [grant] = await this.database
      .select({
        userId: roleGrants.userId,
        role: roleGrants.role,
        scopeType: roleGrants.scopeType,
        scopeId: roleGrants.scopeId,
        username: users.username,
      })
      .from(roleGrants)
      .innerJoin(users, eq(users.id, roleGrants.userId))
      .where(
        and(
          eq(roleGrants.id, roleGrantId),
          eq(roleGrants.userId, userId),
          eq(users.status, 'ACTIVE'),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
        ),
      )
      .limit(1);
    if (!grant) {
      throw new Error(
        'Cannot create a session without an active user role grant.',
      );
    }
    if (!['GLOBAL', 'UNIT', 'JURISDICTION'].includes(grant.scopeType)) {
      throw new Error(
        `Unsupported authentication role scope: ${grant.scopeType}`,
      );
    }

    await this.database.transaction(async (tx) => {
      await tx.insert(authSessions).values({
        userId,
        roleGrantId,
        tokenHash,
        expiresAt,
      });
      await tx.insert(authLoginActivities).values({
        userId,
        username: grant.username,
        role: grant.role,
        action: 'LOGIN_SUCCESS',
        ipAddress,
        details: 'Authenticated session created',
      });
      await tx
        .update(users)
        .set({ lastLoginAt: now, updatedAt: now })
        .where(eq(users.id, userId));
    });

    return { token, expiresAt };
  }

  async resolveSession(token: string): Promise<PersistedAuthContext | null> {
    if (!token || token.length > 256) return null;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const now = new Date();
    const [record] = await this.database
      .select({
        sessionId: authSessions.id,
        userId: users.id,
        username: users.username,
        fullName: users.fullName,
        designation: users.designation,
        email: users.email,
        mobile: users.mobile,
        status: users.status,
        lockedUntil: users.lockedUntil,
        failedLoginAttempts: users.failedLoginAttempts,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
        roleGrantId: roleGrants.id,
        role: roleGrants.role,
        scopeType: roleGrants.scopeType,
        scopeId: roleGrants.scopeId,
      })
      .from(authSessions)
      .innerJoin(users, eq(users.id, authSessions.userId))
      .innerJoin(roleGrants, eq(roleGrants.id, authSessions.roleGrantId))
      .where(
        and(
          eq(authSessions.tokenHash, tokenHash),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, now),
          eq(users.status, 'ACTIVE'),
          or(isNull(users.lockedUntil), lte(users.lockedUntil, now)),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          // A grant's validity window must still cover every request.
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
        ),
      )
      .limit(1);

    if (!record) return null;
    if (!['GLOBAL', 'UNIT', 'JURISDICTION'].includes(record.scopeType))
      return null;
    if (
      record.role === 'UNIT' &&
      (record.scopeType !== 'UNIT' || !record.scopeId)
    ) {
      return null;
    }

    await this.database
      .update(authSessions)
      .set({ lastSeenAt: now })
      .where(eq(authSessions.id, record.sessionId));

    const unitIds: string[] = [];
    if (record.role === 'UNIT' && record.scopeId) {
      const memberships = await this.database
        .select({ unitId: unitMemberships.unitId })
        .from(unitMemberships)
        .innerJoin(units, eq(units.id, unitMemberships.unitId))
        .where(
          and(
            eq(unitMemberships.userId, record.userId),
            eq(unitMemberships.unitId, record.scopeId!),
            eq(units.status, 'ACTIVE'),
            isNull(unitMemberships.revokedAt),
            or(
              isNull(unitMemberships.expiresAt),
              gt(unitMemberships.expiresAt, now),
            ),
          ),
        );
      unitIds.push(...memberships.map((membership) => membership.unitId));
      if (!unitIds.includes(record.scopeId)) return null;
    } else if (
      record.role === 'ASSOCIATE' &&
      ['GLOBAL', 'UNIT', 'JURISDICTION'].includes(record.scopeType)
    ) {
      const authorisations = await this.database
        .select({ unitId: associateAuthorisations.unitId })
        .from(associateAuthorisations)
        .innerJoin(units, eq(units.id, associateAuthorisations.unitId))
        .where(
          and(
            eq(associateAuthorisations.associateUserId, record.userId),
            eq(associateAuthorisations.status, 'ACTIVE'),
            lte(associateAuthorisations.validFrom, now),
            gte(associateAuthorisations.validUntil, now),
            eq(units.status, 'ACTIVE'),
            record.scopeType === 'JURISDICTION'
              ? eq(units.jurisdictionCode, record.scopeId!)
              : undefined,
            record.scopeType === 'UNIT'
              ? eq(associateAuthorisations.unitId, record.scopeId!)
              : undefined,
          ),
        );
      unitIds.push(
        ...authorisations.map((authorisation) => authorisation.unitId),
      );
    }

    const delegations =
      record.scopeType === 'JURISDICTION' && record.scopeId
        ? await this.database
            .select({ fromUserId: officerDelegations.fromUserId })
            .from(officerDelegations)
            .innerJoin(
              roleGrants,
              eq(roleGrants.userId, officerDelegations.fromUserId),
            )
            .innerJoin(users, eq(users.id, officerDelegations.fromUserId))
            .where(
              and(
                eq(officerDelegations.toUserId, record.userId),
                isNull(officerDelegations.endedAt),
                lte(officerDelegations.validFrom, now),
                gte(officerDelegations.validUntil, now),
                eq(officerDelegations.jurisdictionCode, record.scopeId),
                eq(users.status, 'ACTIVE'),
                eq(roleGrants.role, record.role),
                isNull(roleGrants.revokedAt),
                lte(roleGrants.validFrom, now),
                or(
                  isNull(roleGrants.validUntil),
                  gte(roleGrants.validUntil, now),
                ),
                eq(roleGrants.scopeType, record.scopeType),
                eq(roleGrants.scopeId, record.scopeId),
              ),
            )
        : [];

    const user: UserAccount = {
      id: record.userId,
      username: record.username,
      password: '',
      fullName: record.fullName,
      role: record.role as StakeholderRole,
      email: record.email,
      mobile: record.mobile,
      designation: record.designation,
      active: record.status === 'ACTIVE',
      locked: false,
      failedAttempts: record.failedLoginAttempts,
      lastLoginAt: record.lastLoginAt?.toISOString(),
      createdAt: record.createdAt.toISOString(),
      ...(record.role === 'UNIT' && unitIds[0] ? { unitId: unitIds[0] } : {}),
      ...(record.scopeType === 'JURISDICTION' && record.scopeId
        ? { jurisdictionId: record.scopeId }
        : {}),
    };

    return {
      user,
      roleGrantId: record.roleGrantId,
      scopeType: record.scopeType,
      scopeId: record.scopeId,
      authorisedUnitIds: [...new Set(unitIds)],
      delegatedFromUserIds: [
        ...new Set(delegations.map((delegation) => delegation.fromUserId)),
      ],
    };
  }

  async revokeSession(token: string, userId: string): Promise<boolean> {
    if (!token || token.length > 256) return false;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [session] = await this.database
      .select({
        id: authSessions.id,
        role: roleGrants.role,
        username: users.username,
      })
      .from(authSessions)
      .innerJoin(users, eq(users.id, authSessions.userId))
      .innerJoin(roleGrants, eq(roleGrants.id, authSessions.roleGrantId))
      .where(
        and(
          eq(authSessions.tokenHash, tokenHash),
          eq(authSessions.userId, userId),
          isNull(authSessions.revokedAt),
        ),
      )
      .limit(1);
    if (!session) return false;

    await this.database.transaction(async (tx) => {
      await tx
        .update(authSessions)
        .set({ revokedAt: new Date() })
        .where(eq(authSessions.id, session.id));
      await tx.insert(authLoginActivities).values({
        userId,
        username: session.username,
        role: session.role,
        action: 'LOGOUT',
        ipAddress: 'unknown',
        details: 'Session revoked by user',
      });
    });
    return true;
  }
}
