import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gt, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type {
  AssociateAuthorisation,
  DepartmentCode,
  LoginActivity,
  OfficerDelegation,
  StakeholderRole,
  UnitMaster,
  UnitPermission,
  UnitSubRole,
  UserAccount,
} from '../common/types.js';
import {
  DEFAULT_UNIT_PERMISSIONS,
  defaultDepartmentForSubRole,
  resolveUnitPermissions,
} from '../common/rbac.js';
import {
  associateAuthorisations,
  authLoginActivities,
  authCredentialSetupTokens,
  authOtpChallenges,
  authSessions,
  officerDelegations,
  gidcJurisdictions,
  gidcUnitMasters,
  roleGrants,
  schema,
  units,
  unitMemberships,
  users,
} from '../database/schema.js';
import {
  encryptPrivateValue,
  fingerprintPan,
} from '../database/pan-crypto.js';
import { requireSimulationEnabled } from '../common/runtime-config.js';

const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;
const delegateUser = alias(users, 'delegate');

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
  authorisedUnitServices: Record<string, string[]>;
  delegatedFromUserIds: string[];
  delegatedJurisdictionIds: string[];
  unit?: {
    id: string;
    gidcUnitId: string;
    name: string;
    jurisdictionId: string;
    status: string;
  };
}

@Injectable()
export class AuthPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async listDemoPersonas(
    demoAccountRoles: Record<string, StakeholderRole>,
  ) {
    const now = new Date();
    const personas = await Promise.all(
      Object.entries(demoAccountRoles).map(async ([username, expectedRole]) => {
        const [record] = await this.database
          .select({
            id: users.id,
            username: users.username,
            fullName: users.fullName,
            designation: users.designation,
            role: roleGrants.role,
            scopeType: roleGrants.scopeType,
            scopeId: roleGrants.scopeId,
            subRole: unitMemberships.subRole,
          })
          .from(users)
          .innerJoin(roleGrants, eq(roleGrants.userId, users.id))
          .leftJoin(
            unitMemberships,
            and(
              eq(unitMemberships.userId, users.id),
              isNull(unitMemberships.revokedAt),
            ),
          )
          .where(
            and(
              sql`lower(${users.username}) = ${username}`,
              eq(users.status, 'ACTIVE'),
              eq(roleGrants.role, expectedRole),
              isNull(roleGrants.revokedAt),
              lte(roleGrants.validFrom, now),
              or(
                isNull(roleGrants.validUntil),
                gte(roleGrants.validUntil, now),
              ),
            ),
          )
          .limit(1);
        if (!record) return null;

        return {
          id: record.id,
          username: record.username,
          fullName: record.fullName,
          role: record.role,
          designation: record.designation,
          subRole: record.subRole ?? undefined,
          unitId:
            record.scopeType === 'UNIT'
              ? (record.scopeId ?? undefined)
              : undefined,
          jurisdictionId:
            record.scopeType === 'JURISDICTION'
              ? (record.scopeId ?? undefined)
              : undefined,
        };
      }),
    );

    return personas.filter((persona) => persona !== null);
  }

  async registerUnitLogin(input: {
    gidcUnitId: string;
    pan: string;
    fullName: string;
    email: string;
    mobile: string;
    username: string;
    password: string;
  }): Promise<{ user: UserAccount; unitId: string }> {
    const normalizedUnitId = input.gidcUnitId.trim().toUpperCase();
    const normalizedPan = input.pan.trim().toUpperCase();
    const username = input.username.trim();
    const email = input.email.trim().toLowerCase();
    if (
      !normalizedUnitId ||
      !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(normalizedPan) ||
      !/^[A-Z0-9._-]{3,64}$/i.test(username) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !input.fullName.trim() ||
      !input.mobile.trim() ||
      input.password.length < 12 ||
      input.password.length > 128 ||
      !/[a-z]/.test(input.password) ||
      !/[A-Z]/.test(input.password) ||
      !/[0-9]/.test(input.password) ||
      !/[^A-Za-z0-9]/.test(input.password)
    ) {
      throw new BadRequestException('Unit registration details are invalid.');
    }

    const [master] = await this.database
      .select({
        id: gidcUnitMasters.id,
        gidcUnitId: gidcUnitMasters.gidcUnitId,
        panFingerprint: gidcUnitMasters.panFingerprint,
        status: gidcUnitMasters.status,
        name: gidcUnitMasters.name,
      })
      .from(gidcUnitMasters)
      .where(sql`upper(${gidcUnitMasters.gidcUnitId}) = ${normalizedUnitId}`)
      .limit(1);
    if (
      !master ||
      master.status !== 'ACTIVE' ||
      master.panFingerprint !== fingerprintPan(normalizedPan)
    ) {
      throw new UnauthorizedException(
        'GIDC unit ID or PAN could not be verified against the unit master.',
      );
    }

    const [authUnit] = await this.database
      .select({ id: units.id, status: units.status })
      .from(units)
      .where(
        sql`upper(${units.gidcUnitId}) = ${normalizedUnitId}`,
      )
      .limit(1);
    if (!authUnit || authUnit.status !== 'ACTIVE') {
      throw new UnauthorizedException(
        'Unit authentication profile is not active.',
      );
    }

    const userId = randomUUID();
    const now = new Date();
    const passwordHash = await hashPasswordScrypt(input.password);
    try {
      await this.database.transaction(async (tx) => {
        await tx.insert(users).values({
          id: userId,
          username,
          passwordHash,
          fullName: input.fullName.trim(),
          email,
          mobile: input.mobile.trim(),
          designation: 'Unit Authorised Signatory',
          status: 'ACTIVE',
          failedLoginAttempts: 0,
          createdAt: now,
          updatedAt: now,
          passwordChangedAt: now,
        });
        await tx.insert(roleGrants).values({
          userId,
          role: 'UNIT',
          scopeType: 'UNIT',
          scopeId: authUnit.id,
          grantedByUserId: userId,
          grantedAt: now,
          validFrom: now,
        });
        await tx.insert(unitMemberships).values({
          userId,
          unitId: authUnit.id,
          subRole: 'SIGNATORY',
          grantedByUserId: userId,
          grantedAt: now,
        });
        await tx
          .update(gidcUnitMasters)
          .set({ verifiedFirstLogin: true, updatedAt: now })
          .where(eq(gidcUnitMasters.id, master.id));
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new BadRequestException('Username or email is already registered.');
      }
      throw error;
    }

    return {
      unitId: master.id,
      user: {
        id: userId,
        username,
        password: '',
        fullName: input.fullName.trim(),
        role: 'UNIT',
        subRole: 'SIGNATORY',
        unitId: master.id,
        email,
        mobile: input.mobile.trim(),
        designation: 'Unit Authorised Signatory',
        active: true,
        locked: false,
        failedAttempts: 0,
        createdAt: now.toISOString(),
      },
    };
  }

  async registerDemoUnit(input: {
    name: string;
    code: string;
    email: string;
    password: string;
  }): Promise<{ user: UserAccount; unitId: string; created: boolean }> {
    const name = input.name.trim().replace(/\s+/g, ' ');
    const code = input.code.trim().toUpperCase();
    const email = input.email.trim().toLowerCase();
    if (
      name.length < 2 ||
      name.length > 120 ||
      !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code) ||
      code.length > 64 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      input.password.length < 8 ||
      input.password.length > 128 ||
      !/[a-z]/.test(input.password) ||
      !/[A-Z]/.test(input.password) ||
      !/[0-9]/.test(input.password)
    ) {
      throw new BadRequestException('Demo unit registration details are invalid.');
    }

    const passwordHash = await hashPasswordScrypt(input.password);
    const now = new Date();
    const panPlaceholder = `DEMO-${code}`;

    try {
      return await this.database.transaction(async (tx) => {
        const [existingMaster] = await tx
          .select({
            id: gidcUnitMasters.id,
            gidcUnitId: gidcUnitMasters.gidcUnitId,
            name: gidcUnitMasters.name,
            registrationMode: gidcUnitMasters.registrationMode,
          })
          .from(gidcUnitMasters)
          .where(
            or(
              sql`lower(${gidcUnitMasters.gidcUnitId}) = ${code.toLowerCase()}`,
              sql`lower(${gidcUnitMasters.name}) = ${name.toLowerCase()}`,
            ),
          )
          .limit(1);

        if (existingMaster) {
          throw new ConflictException(
            'Unit name, code, or email is already registered.',
          );
        }

        const [existingUnit] = await tx
          .select({ id: units.id })
          .from(units)
          .where(
            or(
              sql`lower(${units.gidcUnitId}) = ${code.toLowerCase()}`,
              sql`lower(${units.legalName}) = ${name.toLowerCase()}`,
            ),
          )
          .limit(1);
        if (existingUnit) {
          throw new ConflictException(
            'Unit name, code, or email is already registered.',
          );
        }

        const [existingEmail] = await tx
          .select({ id: users.id })
          .from(users)
          .where(sql`lower(${users.email}) = ${email}`)
          .limit(1);
        if (existingEmail) {
          throw new ConflictException(
            'Unit name, code, or email is already registered.',
          );
        }

        const unitId = randomUUID();
        const userId = randomUUID();
        const fullName = `${name} Administrator`;
        await tx.insert(units).values({
          id: unitId,
          gidcUnitId: code,
          legalName: name,
          panEncrypted: encryptPrivateValue(panPlaceholder),
          estateCode: 'DEMO',
          jurisdictionCode: 'DEMO',
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(gidcUnitMasters).values({
          id: unitId,
          gidcUnitId: code,
          name,
          estateId: 'DEMO',
          plotNo: 'DEMO',
          jurisdictionId: 'DEMO',
          panEncrypted: encryptPrivateValue(panPlaceholder),
          panFingerprint: fingerprintPan(panPlaceholder),
          constitution: 'PROPRIETORSHIP',
          registeredHeadcount: 0,
          address: 'Demo tenant; not a verified GIDC address.',
          bankAccountMasked: '****',
          ifsc: 'DEMO0000000',
          authorisedSignatoryName: fullName,
          authorisedSignatoryMobile: '0000000000',
          authorisedSignatoryEmail: email,
          verifiedFirstLogin: true,
          status: 'ACTIVE',
          registrationMode: 'DEMO',
          updatedAt: now,
        });
        await tx.insert(users).values({
          id: userId,
          username: email,
          passwordHash,
          fullName,
          email,
          mobile: '0000000000',
          designation: 'Demo Unit Administrator',
          status: 'ACTIVE',
          failedLoginAttempts: 0,
          createdAt: now,
          updatedAt: now,
          passwordChangedAt: now,
        });
        await tx.insert(roleGrants).values({
          userId,
          role: 'UNIT',
          scopeType: 'UNIT',
          scopeId: unitId,
          grantedByUserId: userId,
          grantedAt: now,
          validFrom: now,
        });
        await tx.insert(unitMemberships).values({
          userId,
          unitId,
          subRole: 'SIGNATORY',
          grantedByUserId: userId,
          grantedAt: now,
        });

        return {
          unitId,
          created: true,
          user: {
            id: userId,
            username: email,
            password: '',
            fullName,
            role: 'UNIT',
            subRole: 'SIGNATORY',
            unitId,
            email,
            mobile: '0000000000',
            designation: 'Demo Unit Administrator',
            active: true,
            locked: false,
            failedAttempts: 0,
            createdAt: now.toISOString(),
          },
        };
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new ConflictException(
          'Unit name, code, or email is already registered.',
        );
      }
      throw error;
    }
  }

  async createSubUser(
    actor: UserAccount,
    input: {
      username: string;
      fullName: string;
      email: string;
      mobile: string;
      subRole: UnitSubRole;
      designation: string;
      department?: DepartmentCode;
      permissions?: UnitPermission[];
      password?: string;
    },
  ): Promise<{ user: UserAccount; credentialSetupToken?: string; expiresAt?: Date }> {
    if (!actor.unitId) throw new BadRequestException('Unit association is required.');
    const username = input.username.trim();
    const email = input.email.trim().toLowerCase();
    if (
      !/^[A-Z0-9._-]{3,64}$/i.test(username) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !input.fullName.trim() ||
      !input.mobile.trim() ||
      !input.designation.trim()
    ) {
      throw new BadRequestException('Sub-user profile details are invalid.');
    }
    if (input.password !== undefined && input.password.trim().length > 0 && input.password.trim().length < 8) {
      throw new BadRequestException('Initial password must be at least 8 characters.');
    }

    const [master] = await this.database
      .select({
        id: gidcUnitMasters.id,
        gidcUnitId: gidcUnitMasters.gidcUnitId,
      })
      .from(gidcUnitMasters)
      .where(eq(gidcUnitMasters.id, actor.unitId))
      .limit(1);
    if (!master) throw new NotFoundException('Unit master record not found.');
    const [authUnit] = await this.database
      .select({ id: units.id })
      .from(units)
      .where(eq(units.gidcUnitId, master.gidcUnitId))
      .limit(1);
    if (!authUnit) throw new NotFoundException('Unit authentication profile not found.');

    const department = input.department ?? defaultDepartmentForSubRole(input.subRole);
    const resolvedPermissions = resolveUnitPermissions({
      role: 'UNIT',
      subRole: input.subRole,
      unitPermissions: input.permissions,
    });
    const passwordHash =
      input.password && input.password.trim().length > 0
        ? await hashPasswordScrypt(input.password.trim())
        : null;
    const isActiveImmediately = Boolean(passwordHash);

    const userId = randomUUID();
    const rawToken = isActiveImmediately ? undefined : randomBytes(32).toString('base64url');
    const tokenHash = rawToken ? createHash('sha256').update(rawToken).digest('hex') : undefined;
    const now = new Date();
    const expiresAt = rawToken ? new Date(now.getTime() + 60 * 60 * 1000) : undefined;
    try {
      await this.database.transaction(async (tx) => {
        await tx.insert(users).values({
          id: userId,
          username,
          fullName: input.fullName.trim(),
          email,
          mobile: input.mobile.trim(),
          designation: input.designation.trim(),
          passwordHash,
          status: isActiveImmediately ? 'ACTIVE' : 'INVITED',
        });
        await tx.insert(roleGrants).values({
          userId,
          role: 'UNIT',
          scopeType: 'UNIT',
          scopeId: authUnit.id,
          grantedByUserId: actor.id,
          grantedAt: now,
          validFrom: now,
        });
        await tx.insert(unitMemberships).values({
          userId,
          unitId: authUnit.id,
          subRole: input.subRole,
          department,
          permissions: resolvedPermissions,
          grantedByUserId: actor.id,
          grantedAt: now,
        });
        if (tokenHash && expiresAt) {
          await tx.insert(authCredentialSetupTokens).values({
            userId,
            tokenHash,
            createdByUserId: actor.id,
            expiresAt,
          });
        }
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new BadRequestException('Username or email is already registered.');
      }
      throw error;
    }

    return {
      ...(rawToken ? { credentialSetupToken: rawToken } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      user: {
        id: userId,
        username,
        password: '',
        fullName: input.fullName.trim(),
        role: 'UNIT',
        subRole: input.subRole,
        department,
        unitPermissions: resolvedPermissions,
        unitId: actor.unitId,
        email,
        mobile: input.mobile.trim(),
        designation: input.designation.trim(),
        active: isActiveImmediately,
        locked: false,
        failedAttempts: 0,
        createdAt: now.toISOString(),
      },
    };
  }

  private async assertUnitMemberTarget(unitMasterId: string, targetUserId: string) {
    const [row] = await this.database
      .select({
        userId: users.id,
        username: users.username,
        fullName: users.fullName,
        email: users.email,
        mobile: users.mobile,
        designation: users.designation,
        status: users.status,
        membershipId: unitMemberships.id,
        authUnitId: unitMemberships.unitId,
        subRole: unitMemberships.subRole,
        department: unitMemberships.department,
        permissions: unitMemberships.permissions,
        masterUnitId: gidcUnitMasters.id,
      })
      .from(users)
      .innerJoin(
        unitMemberships,
        and(eq(unitMemberships.userId, users.id), isNull(unitMemberships.revokedAt)),
      )
      .innerJoin(units, eq(units.id, unitMemberships.unitId))
      .innerJoin(gidcUnitMasters, eq(gidcUnitMasters.gidcUnitId, units.gidcUnitId))
      .where(and(eq(users.id, targetUserId), eq(gidcUnitMasters.id, unitMasterId)))
      .limit(1);
    if (!row) {
      throw new NotFoundException('Unit user not found in your industrial unit');
    }
    return row;
  }

  async updateSubUser(
    actor: UserAccount,
    targetUserId: string,
    input: {
      fullName?: string;
      email?: string;
      mobile?: string;
      designation?: string;
      subRole?: UnitSubRole;
      department?: DepartmentCode;
      permissions?: UnitPermission[];
    },
  ): Promise<UserAccount> {
    if (!actor.unitId) throw new BadRequestException('Unit association is required.');
    const target = await this.assertUnitMemberTarget(actor.unitId, targetUserId);
    const nextSubRole = (input.subRole ?? target.subRole) as UnitSubRole;
    const nextDepartment =
      input.department ??
      (input.subRole
        ? defaultDepartmentForSubRole(nextSubRole)
        : ((target.department as DepartmentCode | null) ?? defaultDepartmentForSubRole(nextSubRole)));
    const nextPermissions = resolveUnitPermissions({
      role: 'UNIT',
      subRole: nextSubRole,
      unitPermissions:
        input.permissions !== undefined
          ? input.permissions
          : input.subRole && input.subRole !== target.subRole
            ? undefined
            : ((target.permissions as UnitPermission[] | null) ?? undefined),
    });
    const nextEmail = input.email !== undefined ? input.email.trim().toLowerCase() : target.email;
    const nextMobile = input.mobile !== undefined ? input.mobile.trim() : target.mobile;
    const nextFullName = input.fullName !== undefined ? input.fullName.trim() : target.fullName;
    const nextDesignation = input.designation !== undefined ? input.designation.trim() : target.designation;
    if (!nextFullName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail) || !nextMobile || !nextDesignation) {
      throw new BadRequestException('Invalid user details');
    }
    await this.database.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          fullName: nextFullName,
          email: nextEmail,
          mobile: nextMobile,
          designation: nextDesignation,
          updatedAt: new Date(),
        })
        .where(eq(users.id, targetUserId));
      await tx
        .update(unitMemberships)
        .set({
          subRole: nextSubRole,
          department: nextDepartment,
          permissions: nextPermissions,
        })
        .where(eq(unitMemberships.id, target.membershipId));
    });
    const updated = (await this.listUsers(actor.unitId)).find((u) => u.id === targetUserId);
    if (!updated) throw new NotFoundException('Updated user not found');
    return updated;
  }

  async setSubUserStatus(actor: UserAccount, targetUserId: string, active: boolean) {
    if (!actor.unitId) throw new BadRequestException('Unit association is required.');
    if (actor.id === targetUserId && !active) {
      throw new BadRequestException('You cannot deactivate your own active Unit Admin account.');
    }
    const target = await this.assertUnitMemberTarget(actor.unitId, targetUserId);
    await this.database.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          status: active ? 'ACTIVE' : 'DISABLED',
          updatedAt: new Date(),
        })
        .where(eq(users.id, targetUserId));
      if (!active) {
        await tx
          .update(authSessions)
          .set({ revokedAt: new Date() })
          .where(and(eq(authSessions.userId, targetUserId), isNull(authSessions.revokedAt)));
      }
    });
    return { userId: targetUserId, username: target.username, active };
  }

  async resetSubUserPassword(
    actor: UserAccount,
    targetUserId: string,
    newPassword?: string,
  ) {
    if (!actor.unitId) throw new BadRequestException('Unit association is required.');
    const target = await this.assertUnitMemberTarget(actor.unitId, targetUserId);
    const trimmed = newPassword?.trim();
    if (trimmed) {
      if (trimmed.length < 8) {
        throw new BadRequestException('Password must be at least 8 characters.');
      }
      const passwordHash = await hashPasswordScrypt(trimmed);
      await this.database.transaction(async (tx) => {
        await tx
          .update(users)
          .set({
            passwordHash,
            status: 'ACTIVE',
            failedLoginAttempts: 0,
            lockedUntil: null,
            updatedAt: new Date(),
          })
          .where(eq(users.id, targetUserId));
        await tx
          .update(authSessions)
          .set({ revokedAt: new Date() })
          .where(and(eq(authSessions.userId, targetUserId), isNull(authSessions.revokedAt)));
      });
      return { resetMode: 'PASSWORD', username: target.username, active: true };
    }
    const issued = await this.issueCredentialSetupToken(targetUserId, actor.id);
    return { resetMode: 'TOKEN', username: target.username, ...issued };
  }

  async createGidcUnit(
    unit: UnitMaster,
    codes: { estateCode: string; jurisdictionCode: string },
  ): Promise<UnitMaster> {
    const now = new Date();
    const panNorm = unit.pan.trim().toUpperCase();
    const panFp = fingerprintPan(panNorm);
    const gidcIdNorm = unit.gidcUnitId.trim().toUpperCase();
    const nameNorm = unit.name.trim().toLowerCase();
    const unitId = unit.id || randomUUID();

    await this.database.transaction(async (tx) => {
      const [dupMaster] = await tx
        .select({ id: gidcUnitMasters.id, gidcUnitId: gidcUnitMasters.gidcUnitId })
        .from(gidcUnitMasters)
        .where(
          or(
            sql`lower(${gidcUnitMasters.gidcUnitId}) = ${gidcIdNorm.toLowerCase()}`,
            sql`lower(${gidcUnitMasters.name}) = ${nameNorm}`,
            eq(gidcUnitMasters.panFingerprint, panFp),
          ),
        )
        .limit(1);
      if (dupMaster) {
        throw new ConflictException(
          'A unit with this GIDC Unit ID, name, or Company PAN already exists.',
        );
      }

      const [dupAuthUnit] = await tx
        .select({ id: units.id })
        .from(units)
        .where(sql`lower(${units.gidcUnitId}) = ${gidcIdNorm.toLowerCase()}`)
        .limit(1);
      if (dupAuthUnit) {
        throw new ConflictException(
          'A unit authentication profile with this GIDC Unit ID already exists.',
        );
      }

      const encryptedPan = encryptPrivateValue(panNorm);
      await tx.insert(units).values({
        id: unitId,
        gidcUnitId: gidcIdNorm,
        legalName: unit.name.trim(),
        panEncrypted: encryptedPan,
        estateCode: codes.estateCode,
        jurisdictionCode: codes.jurisdictionCode,
        status: unit.status === 'ACTIVE' ? 'ACTIVE' : 'SUSPENDED',
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(gidcUnitMasters).values({
        id: unitId,
        gidcUnitId: gidcIdNorm,
        name: unit.name.trim(),
        estateId: unit.estateId,
        plotNo: unit.plotNo.trim(),
        jurisdictionId: unit.jurisdictionId,
        panEncrypted: encryptedPan,
        panFingerprint: panFp,
        constitution: unit.constitution,
        gstNumber: unit.gstNumber ?? null,
        registrationDate: unit.registrationDate ?? now.toISOString().slice(0, 10),
        ptrcNumber: unit.ptrcNumber ?? null,
        ptecNumber: unit.ptecNumber ?? null,
        registeredHeadcount: unit.registeredHeadcount,
        address: unit.address.trim(),
        bankAccountMasked: unit.bankAccountMasked,
        ifsc: unit.ifsc,
        authorisedSignatoryName: unit.authorisedSignatoryName.trim(),
        authorisedSignatoryMobile: unit.authorisedSignatoryMobile.trim(),
        authorisedSignatoryEmail: unit.authorisedSignatoryEmail.trim().toLowerCase(),
        verifiedFirstLogin: unit.verifiedFirstLogin,
        status: unit.status,
        registrationMode: 'PRODUCTION',
        updatedAt: now,
      });
    });

    const [created] = await this.database
      .select()
      .from(gidcUnitMasters)
      .where(eq(gidcUnitMasters.id, unitId))
      .limit(1);
    if (!created) throw new Error('Registered unit could not be loaded.');
    return {
      ...unit,
      id: unitId,
      gidcUnitId: gidcIdNorm,
      pan: panNorm,
    };
  }

  async updateGidcUnit(
    unitMasterId: string,
    updated: UnitMaster,
    codes?: { estateCode: string; jurisdictionCode: string },
  ): Promise<UnitMaster> {
    const now = new Date();
    const panNorm = updated.pan.trim().toUpperCase();
    const panFp = fingerprintPan(panNorm);
    const gidcIdNorm = updated.gidcUnitId.trim().toUpperCase();
    await this.database.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(gidcUnitMasters)
        .where(eq(gidcUnitMasters.id, unitMasterId))
        .limit(1);
      if (!existing) throw new NotFoundException('Industrial unit not found');

      const encryptedPan = encryptPrivateValue(panNorm);
      await tx
        .update(gidcUnitMasters)
        .set({
          gidcUnitId: gidcIdNorm,
          name: updated.name.trim(),
          estateId: updated.estateId,
          plotNo: updated.plotNo.trim(),
          jurisdictionId: updated.jurisdictionId,
          panEncrypted: encryptedPan,
          panFingerprint: panFp,
          gstNumber: updated.gstNumber ?? null,
          registrationDate: updated.registrationDate ?? existing.registrationDate,
          constitution: updated.constitution,
          ptrcNumber: updated.ptrcNumber ?? null,
          ptecNumber: updated.ptecNumber ?? null,
          registeredHeadcount: updated.registeredHeadcount,
          address: updated.address.trim(),
          authorisedSignatoryName: updated.authorisedSignatoryName.trim(),
          authorisedSignatoryMobile: updated.authorisedSignatoryMobile.trim(),
          authorisedSignatoryEmail: updated.authorisedSignatoryEmail.trim().toLowerCase(),
          status: updated.status,
          updatedAt: now,
        })
        .where(eq(gidcUnitMasters.id, unitMasterId));

      await tx
        .update(units)
        .set({
          gidcUnitId: gidcIdNorm,
          legalName: updated.name.trim(),
          panEncrypted: encryptedPan,
          ...(codes
            ? {
                estateCode: codes.estateCode,
                jurisdictionCode: codes.jurisdictionCode,
              }
            : {}),
          status: updated.status === 'ACTIVE' ? 'ACTIVE' : 'SUSPENDED',
          updatedAt: now,
        })
        .where(eq(units.gidcUnitId, existing.gidcUnitId));
    });
    return { ...updated, id: unitMasterId, gidcUnitId: gidcIdNorm, pan: panNorm };
  }

  async createUnitAdminForUnit(
    actor: UserAccount,
    unitMasterId: string,
    input: {
      fullName: string;
      email: string;
      mobile: string;
      username: string;
      password?: string;
      designation?: string;
    },
  ): Promise<{ user: UserAccount; credentialSetupToken?: string; expiresAt?: Date }> {
    const username = input.username.trim();
    const email = input.email.trim().toLowerCase();
    if (
      !/^[A-Z0-9._@-]{3,64}$/i.test(username) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !input.fullName.trim() ||
      !input.mobile.trim()
    ) {
      throw new BadRequestException('Invalid Unit Admin profile details.');
    }
    if (input.password !== undefined && input.password.trim().length > 0 && input.password.trim().length < 8) {
      throw new BadRequestException('Initial password must be at least 8 characters.');
    }

    const [master] = await this.database
      .select({
        id: gidcUnitMasters.id,
        gidcUnitId: gidcUnitMasters.gidcUnitId,
        name: gidcUnitMasters.name,
      })
      .from(gidcUnitMasters)
      .where(eq(gidcUnitMasters.id, unitMasterId))
      .limit(1);
    if (!master) throw new NotFoundException('Industrial unit not found.');

    const [authUnit] = await this.database
      .select({ id: units.id })
      .from(units)
      .where(eq(units.gidcUnitId, master.gidcUnitId))
      .limit(1);
    if (!authUnit) {
      throw new NotFoundException('Unit authentication profile not found.');
    }

    const userId = randomUUID();
    const now = new Date();
    const passwordHash =
      input.password && input.password.trim().length > 0
        ? await hashPasswordScrypt(input.password.trim())
        : null;
    const isActiveImmediately = Boolean(passwordHash);
    const rawToken = isActiveImmediately ? undefined : randomBytes(32).toString('base64url');
    const tokenHash = rawToken ? createHash('sha256').update(rawToken).digest('hex') : undefined;
    const expiresAt = rawToken ? new Date(now.getTime() + 60 * 60 * 1000) : undefined;
    const permissions = DEFAULT_UNIT_PERMISSIONS.UNIT_ADMIN;

    try {
      await this.database.transaction(async (tx) => {
        await tx.insert(users).values({
          id: userId,
          username,
          fullName: input.fullName.trim(),
          email,
          mobile: input.mobile.trim(),
          designation: input.designation?.trim() || 'Unit Administrator',
          passwordHash,
          status: isActiveImmediately ? 'ACTIVE' : 'INVITED',
          ...(passwordHash ? { passwordChangedAt: now } : {}),
        });
        await tx.insert(roleGrants).values({
          userId,
          role: 'UNIT',
          scopeType: 'UNIT',
          scopeId: authUnit.id,
          grantedByUserId: actor.id,
          grantedAt: now,
          validFrom: now,
        });
        await tx.insert(unitMemberships).values({
          userId,
          unitId: authUnit.id,
          subRole: 'UNIT_ADMIN',
          department: 'ADMIN',
          permissions,
          grantedByUserId: actor.id,
          grantedAt: now,
        });
        if (tokenHash && expiresAt) {
          await tx.insert(authCredentialSetupTokens).values({
            userId,
            tokenHash,
            createdByUserId: actor.id,
            expiresAt,
          });
        }
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new ConflictException('Username or email is already registered.');
      }
      throw error;
    }

    return {
      ...(rawToken ? { credentialSetupToken: rawToken } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      user: {
        id: userId,
        username,
        password: '',
        fullName: input.fullName.trim(),
        role: 'UNIT',
        subRole: 'UNIT_ADMIN',
        department: 'ADMIN',
        unitPermissions: permissions,
        unitId: master.id,
        email,
        mobile: input.mobile.trim(),
        designation: input.designation?.trim() || 'Unit Administrator',
        active: isActiveImmediately,
        locked: false,
        failedAttempts: 0,
        createdAt: now.toISOString(),
      },
    };
  }

  async listUsers(unitMasterId?: string): Promise<UserAccount[]> {
    const now = new Date();
    const rows = await this.database
      .select({
        id: users.id,
        username: users.username,
        fullName: users.fullName,
        email: users.email,
        mobile: users.mobile,
        designation: users.designation,
        status: users.status,
        lockedUntil: users.lockedUntil,
        failedLoginAttempts: users.failedLoginAttempts,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
        role: roleGrants.role,
        subRole: unitMemberships.subRole,
        department: unitMemberships.department,
        unitPermissions: unitMemberships.permissions,
        unitId: gidcUnitMasters.id,
        jurisdictionCode: roleGrants.scopeId,
        jurisdictionId: gidcJurisdictions.id,
      })
      .from(users)
      .innerJoin(
        roleGrants,
        and(
          eq(roleGrants.userId, users.id),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
        ),
      )
      .leftJoin(
        unitMemberships,
        and(
          eq(unitMemberships.userId, users.id),
          isNull(unitMemberships.revokedAt),
        ),
      )
      .leftJoin(units, eq(units.id, unitMemberships.unitId))
      .leftJoin(
        gidcUnitMasters,
        eq(gidcUnitMasters.gidcUnitId, units.gidcUnitId),
      )
      .leftJoin(
        gidcJurisdictions,
        eq(gidcJurisdictions.code, roleGrants.scopeId),
      )
      .where(unitMasterId ? eq(gidcUnitMasters.id, unitMasterId) : undefined)
      .orderBy(desc(users.createdAt), asc(users.username));

    const unique = new Map<string, UserAccount>();
    for (const row of rows) {
      const key = `${row.id}:${row.role}`;
      if (unique.has(key)) continue;
      const subRole = (row.subRole as UnitSubRole | null) ?? undefined;
      const department =
        (row.department as DepartmentCode | null) ??
        (subRole ? defaultDepartmentForSubRole(subRole) : undefined);
      const unitPermissions =
        row.role === 'UNIT'
          ? resolveUnitPermissions({
              role: 'UNIT',
              subRole: subRole ?? 'SIGNATORY',
              unitPermissions: (row.unitPermissions as UnitPermission[] | null) ?? undefined,
            })
          : undefined;
      unique.set(key, {
        id: row.id,
        username: row.username,
        password: '',
        fullName: row.fullName,
        role: row.role,
        ...(subRole ? { subRole } : {}),
        ...(department ? { department } : {}),
        ...(unitPermissions ? { unitPermissions } : {}),
        ...(row.unitId ? { unitId: row.unitId } : {}),
        ...(row.jurisdictionId ? { jurisdictionId: row.jurisdictionId } : {}),
        email: row.email,
        mobile: row.mobile,
        designation: row.designation,
        active: row.status === 'ACTIVE',
        locked:
          row.status === 'LOCKED' ||
          Boolean(row.lockedUntil && row.lockedUntil > now),
        failedAttempts: row.failedLoginAttempts,
        lastLoginAt: row.lastLoginAt?.toISOString(),
        createdAt: row.createdAt.toISOString(),
      });
    }
    return [...unique.values()];
  }

  async listAssociateAuthorisations(filters: {
    unitMasterId?: string;
    associateUserId?: string;
  } = {}): Promise<AssociateAuthorisation[]> {
    const rows = await this.database
      .select({
        id: associateAuthorisations.id,
        unitId: gidcUnitMasters.id,
        associateUserId: associateAuthorisations.associateUserId,
        associateName: users.fullName,
        services: associateAuthorisations.services,
        validFrom: associateAuthorisations.validFrom,
        validTo: associateAuthorisations.validUntil,
        status: associateAuthorisations.status,
        eSignRef: associateAuthorisations.eSignRef,
        approvedBy: associateAuthorisations.approvedByUserId,
        approvedAt: associateAuthorisations.approvedAt,
        revokedAt: associateAuthorisations.revokedAt,
        createdAt: associateAuthorisations.createdAt,
      })
      .from(associateAuthorisations)
      .innerJoin(users, eq(users.id, associateAuthorisations.associateUserId))
      .innerJoin(units, eq(units.id, associateAuthorisations.unitId))
      .innerJoin(
        gidcUnitMasters,
        eq(gidcUnitMasters.gidcUnitId, units.gidcUnitId),
      )
      .where(
        and(
          filters.unitMasterId
            ? eq(gidcUnitMasters.id, filters.unitMasterId)
            : undefined,
          filters.associateUserId
            ? eq(associateAuthorisations.associateUserId, filters.associateUserId)
            : undefined,
        ),
      )
      .orderBy(desc(associateAuthorisations.createdAt));
    const now = new Date();
    return rows.map((row) => ({
      id: row.id,
      unitId: row.unitId,
      associateUserId: row.associateUserId,
      associateName: row.associateName,
      services: row.services as AssociateAuthorisation['services'],
      validFrom: row.validFrom.toISOString().slice(0, 10),
      validTo: row.validTo.toISOString().slice(0, 10),
      status:
        row.status === 'ACTIVE' && row.validTo < now
          ? 'EXPIRED'
          : (row.status as AssociateAuthorisation['status']),
      eSignRef: row.eSignRef ?? undefined,
      approvedBy: row.approvedBy ?? undefined,
      approvedAt: row.approvedAt?.toISOString(),
      revokedAt: row.revokedAt?.toISOString(),
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async requestAssociateAuthorisation(
    associateUser: UserAccount,
    input: {
      unitId: string;
      services: AssociateAuthorisation['services'];
      validFrom: string;
      validTo: string;
    },
  ): Promise<AssociateAuthorisation> {
    if (
      !Array.isArray(input.services) ||
      input.services.length === 0 ||
      input.services.some(
        (service) =>
          ![
            'EMPLOYEE_MASTER',
            'RETURN_PREPARATION',
            'PAYMENT_PREP',
            'REFUND_PREP',
            'SCRUTINY_REPLY',
          ].includes(service),
      )
    ) {
      throw new BadRequestException('At least one valid associate service is required.');
    }
    const from = new Date(`${input.validFrom}T00:00:00.000Z`);
    const to = new Date(`${input.validTo}T23:59:59.999Z`);
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      from.toISOString().slice(0, 10) !== input.validFrom ||
      to.toISOString().slice(0, 10) !== input.validTo ||
      to <= from
    ) {
      throw new BadRequestException('Authorisation validity dates are invalid.');
    }
    const [master] = await this.database
      .select({ id: gidcUnitMasters.id, gidcUnitId: gidcUnitMasters.gidcUnitId })
      .from(gidcUnitMasters)
      .where(
        or(
          eq(gidcUnitMasters.id, input.unitId),
          sql`upper(${gidcUnitMasters.gidcUnitId}) = ${input.unitId.trim().toUpperCase()}`,
        ),
      )
      .limit(1);
    if (!master) throw new NotFoundException('Target unit not found.');
    const [authUnit] = await this.database
      .select({ id: units.id, status: units.status })
      .from(units)
      .where(eq(units.gidcUnitId, master.gidcUnitId))
      .limit(1);
    if (!authUnit || authUnit.status !== 'ACTIVE') {
      throw new BadRequestException('Target unit authentication profile is inactive.');
    }
    const id = randomUUID();
    const [row] = await this.database
      .insert(associateAuthorisations)
      .values({
        id,
        associateUserId: associateUser.id,
        unitId: authUnit.id,
        services: input.services,
        status: 'PENDING',
        validFrom: from,
        validUntil: to,
      })
      .returning();
    return {
      id: row.id,
      unitId: master.id,
      associateUserId: associateUser.id,
      associateName: associateUser.fullName,
      services: row.services as AssociateAuthorisation['services'],
      validFrom: row.validFrom.toISOString().slice(0, 10),
      validTo: row.validUntil.toISOString().slice(0, 10),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async decideAssociateAuthorisation(
    actor: UserAccount,
    id: string,
    decision: 'APPROVE' | 'REVOKE',
  ): Promise<AssociateAuthorisation> {
    const [record] = await this.database
      .select({
        id: associateAuthorisations.id,
        unitId: gidcUnitMasters.id,
        associateUserId: associateAuthorisations.associateUserId,
        associateName: users.fullName,
        services: associateAuthorisations.services,
        validFrom: associateAuthorisations.validFrom,
        validTo: associateAuthorisations.validUntil,
        status: associateAuthorisations.status,
        createdAt: associateAuthorisations.createdAt,
      })
      .from(associateAuthorisations)
      .innerJoin(users, eq(users.id, associateAuthorisations.associateUserId))
      .innerJoin(units, eq(units.id, associateAuthorisations.unitId))
      .innerJoin(
        gidcUnitMasters,
        eq(gidcUnitMasters.gidcUnitId, units.gidcUnitId),
      )
      .where(eq(associateAuthorisations.id, id))
      .limit(1);
    if (!record) throw new NotFoundException('Authorisation record not found.');
    if (!actor.unitId || actor.unitId !== record.unitId) {
      throw new ForbiddenException('Only the owning unit may decide this authorisation.');
    }
    if (decision === 'APPROVE') requireSimulationEnabled('e-sign');
    const now = new Date();
    const [updated] = await this.database
      .update(associateAuthorisations)
      .set(
        decision === 'APPROVE'
          ? {
              status: 'ACTIVE',
              approvedByUserId: actor.id,
              approvedAt: now,
              eSignRef: `SIMULATED-ESIGN-${randomUUID()}`,
            }
          : {
              status: 'REVOKED',
              revokedByUserId: actor.id,
              revokedAt: now,
            },
      )
      .where(
        and(
          eq(associateAuthorisations.id, id),
          decision === 'APPROVE'
            ? eq(associateAuthorisations.status, 'PENDING')
            : undefined,
        ),
      )
      .returning();
    if (!updated) {
      throw new BadRequestException('Authorisation is not in a state that can be changed.');
    }
    return {
      ...record,
      services: record.services as AssociateAuthorisation['services'],
      validFrom: record.validFrom.toISOString().slice(0, 10),
      validTo: record.validTo.toISOString().slice(0, 10),
      status: updated.status,
      eSignRef: updated.eSignRef ?? undefined,
      approvedBy: updated.approvedByUserId ?? undefined,
      approvedAt: updated.approvedAt?.toISOString(),
      revokedAt: updated.revokedAt?.toISOString(),
      createdAt: record.createdAt.toISOString(),
    };
  }

  async listDelegations(actor?: UserAccount): Promise<OfficerDelegation[]> {
    const rows = await this.database
      .select({
        id: officerDelegations.id,
        fromUserId: officerDelegations.fromUserId,
        fromUserName: users.fullName,
        toUserId: officerDelegations.toUserId,
        toUserName: delegateUser.fullName,
        role: roleGrants.role,
        jurisdictionCode: officerDelegations.jurisdictionCode,
        validFrom: officerDelegations.validFrom,
        validTo: officerDelegations.validUntil,
        reason: officerDelegations.reason,
        endedAt: officerDelegations.endedAt,
        createdAt: officerDelegations.createdAt,
      })
      .from(officerDelegations)
      .innerJoin(users, eq(users.id, officerDelegations.fromUserId))
      .innerJoin(delegateUser, eq(delegateUser.id, officerDelegations.toUserId))
      .innerJoin(roleGrants, eq(roleGrants.userId, officerDelegations.fromUserId))
      .where(
        and(
          actor &&
          !['SYSTEM_ADMIN', 'LEADERSHIP_AUDITOR'].includes(actor.role)
            ? or(
                eq(officerDelegations.fromUserId, actor.id),
                eq(officerDelegations.toUserId, actor.id),
              )
            : undefined,
          isNull(roleGrants.revokedAt),
        ),
      )
      .orderBy(desc(officerDelegations.createdAt));
    const jurisdictions = await this.database
      .select({ id: gidcJurisdictions.id, code: gidcJurisdictions.code })
      .from(gidcJurisdictions);
    const idByCode = new Map(
      jurisdictions.map((jurisdiction) => [
        jurisdiction.code,
        jurisdiction.id,
      ]),
    );
    return rows.map((row) => ({
      id: row.id,
      fromUserId: row.fromUserId,
      fromUserName: row.fromUserName,
      toUserId: row.toUserId,
      toUserName: row.toUserName,
      role: row.role,
      jurisdictionId: idByCode.get(row.jurisdictionCode),
      validFrom: row.validFrom.toISOString().slice(0, 10),
      validTo: row.validTo.toISOString().slice(0, 10),
      reason: row.reason,
      status: row.endedAt ? 'ENDED' : 'ACTIVE',
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async listDelegationCandidates(
    actor: UserAccount,
  ): Promise<Array<{ id: string; fullName: string; designation: string }>> {
    if (!actor.jurisdictionId) {
      throw new BadRequestException(
        'Officer delegation requires a jurisdiction-scoped account.',
      );
    }
    const [jurisdiction] = await this.database
      .select({ code: gidcJurisdictions.code })
      .from(gidcJurisdictions)
      .where(eq(gidcJurisdictions.id, actor.jurisdictionId))
      .limit(1);
    if (!jurisdiction) throw new NotFoundException('Jurisdiction not found.');
    const now = new Date();
    const rows = await this.database
      .select({
        id: users.id,
        fullName: users.fullName,
        designation: users.designation,
      })
      .from(users)
      .innerJoin(roleGrants, eq(roleGrants.userId, users.id))
      .where(
        and(
          eq(users.status, 'ACTIVE'),
          eq(roleGrants.role, actor.role),
          eq(roleGrants.scopeType, 'JURISDICTION'),
          eq(roleGrants.scopeId, jurisdiction.code),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
          sql`${users.id} <> ${actor.id}`,
        ),
      )
      .orderBy(asc(users.fullName));
    return [...new Map(rows.map((row) => [row.id, row])).values()];
  }

  async createDelegation(
    actor: UserAccount,
    input: {
      toUserId: string;
      validFrom: string;
      validTo: string;
      reason: string;
    },
  ): Promise<OfficerDelegation> {
    if (!actor.jurisdictionId) {
      throw new BadRequestException(
        'Officer delegation requires a jurisdiction-scoped account.',
      );
    }
    const from = new Date(`${input.validFrom}T00:00:00.000Z`);
    const to = new Date(`${input.validTo}T23:59:59.999Z`);
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      from.toISOString().slice(0, 10) !== input.validFrom ||
      to.toISOString().slice(0, 10) !== input.validTo ||
      to <= from ||
      !input.reason.trim()
    ) {
      throw new BadRequestException('Delegation dates and reason are required.');
    }
    const [jurisdiction] = await this.database
      .select({ code: gidcJurisdictions.code })
      .from(gidcJurisdictions)
      .where(eq(gidcJurisdictions.id, actor.jurisdictionId))
      .limit(1);
    if (!jurisdiction) throw new NotFoundException('Jurisdiction not found.');
    const now = new Date();
    const [target] = await this.database
      .select({
        id: users.id,
        fullName: users.fullName,
      })
      .from(users)
      .innerJoin(roleGrants, eq(roleGrants.userId, users.id))
      .where(
        and(
          eq(users.id, input.toUserId),
          eq(users.status, 'ACTIVE'),
          eq(roleGrants.role, actor.role),
          eq(roleGrants.scopeType, 'JURISDICTION'),
          eq(roleGrants.scopeId, jurisdiction.code),
          isNull(roleGrants.revokedAt),
          lte(roleGrants.validFrom, now),
          or(isNull(roleGrants.validUntil), gte(roleGrants.validUntil, now)),
        ),
      )
      .limit(1);
    if (!target || target.id === actor.id) {
      throw new BadRequestException(
        'Delegate must be a different active officer in the same jurisdiction.',
      );
    }
    const [row] = await this.database
      .insert(officerDelegations)
      .values({
        fromUserId: actor.id,
        toUserId: target.id,
        jurisdictionCode: jurisdiction.code,
        validFrom: from,
        validUntil: to,
        reason: input.reason.trim(),
      })
      .returning();
    return {
      id: row.id,
      fromUserId: actor.id,
      fromUserName: actor.fullName,
      toUserId: target.id,
      toUserName: target.fullName,
      role: actor.role,
      jurisdictionId: actor.jurisdictionId,
      validFrom: row.validFrom.toISOString().slice(0, 10),
      validTo: row.validUntil.toISOString().slice(0, 10),
      reason: row.reason,
      status: 'ACTIVE',
      createdAt: row.createdAt.toISOString(),
    };
  }

  async listLoginHistory(userId?: string): Promise<LoginActivity[]> {
    const rows = await this.database
      .select()
      .from(authLoginActivities)
      .where(userId ? eq(authLoginActivities.userId, userId) : undefined)
      .orderBy(desc(authLoginActivities.occurredAt))
      .limit(500);
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      username: row.username,
      role: row.role,
      action: row.action as LoginActivity['action'],
      ipAddress: row.ipAddress,
      timestamp: row.occurredAt.toISOString(),
      details: row.details,
    }));
  }

  async recoverAccess(
    userId: string,
    actor: UserAccount,
    reason: string,
  ): Promise<{
    unlocked: true;
    username: string;
    credentialSetupToken: string;
    expiresAt: Date;
  }> {
    const [target] = await this.database
      .select({ id: users.id, username: users.username, status: users.status })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!target) throw new NotFoundException('User account not found.');
    if (target.status === 'DISABLED') {
      throw new BadRequestException('Disabled accounts cannot be recovered.');
    }
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    await this.database.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          status: 'ACTIVE',
          failedLoginAttempts: 0,
          lockedUntil: null,
          updatedAt: now,
        })
        .where(eq(users.id, userId));
      await tx
        .update(authSessions)
        .set({ revokedAt: now })
        .where(
          and(
            eq(authSessions.userId, userId),
            isNull(authSessions.revokedAt),
          ),
        );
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
        createdByUserId: actor.id,
        expiresAt,
      });
      await tx.insert(authLoginActivities).values({
        userId,
        username: target.username,
        role: actor.role,
        action: 'ACCESS_RECOVERY',
        ipAddress: 'unknown',
        details: `Credential setup issued by ${actor.fullName}: ${reason.slice(0, 500)}`,
      });
    });
    return {
      unlocked: true,
      username: target.username,
      credentialSetupToken: token,
      expiresAt,
    };
  }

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
        subRole: unitMemberships.subRole,
        department: unitMemberships.department,
        unitPermissions: unitMemberships.permissions,
        scopeType: roleGrants.scopeType,
        scopeId: roleGrants.scopeId,
      })
      .from(authSessions)
      .innerJoin(users, eq(users.id, authSessions.userId))
      .innerJoin(roleGrants, eq(roleGrants.id, authSessions.roleGrantId))
      .leftJoin(
        unitMemberships,
        and(
          eq(unitMemberships.userId, users.id),
          isNull(unitMemberships.revokedAt),
        ),
      )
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
    const authorisedUnitServices: Record<string, string[]> = {};
    let sessionUnit: PersistedAuthContext['unit'];
    if (record.role === 'UNIT' && record.scopeId) {
      const memberships = await this.database
        .select({
          authUnitId: unitMemberships.unitId,
          unitId: gidcUnitMasters.id,
          gidcUnitId: gidcUnitMasters.gidcUnitId,
          name: gidcUnitMasters.name,
          jurisdictionId: gidcUnitMasters.jurisdictionId,
          status: gidcUnitMasters.status,
        })
        .from(unitMemberships)
        .innerJoin(units, eq(units.id, unitMemberships.unitId))
        .innerJoin(
          gidcUnitMasters,
          eq(gidcUnitMasters.gidcUnitId, units.gidcUnitId),
        )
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
      if (!memberships.some((membership) => membership.authUnitId === record.scopeId))
        return null;
      if (memberships[0]) {
        sessionUnit = {
          id: memberships[0].unitId,
          gidcUnitId: memberships[0].gidcUnitId,
          name: memberships[0].name,
          jurisdictionId: memberships[0].jurisdictionId,
          status: memberships[0].status,
        };
      }
    } else if (
      record.role === 'ASSOCIATE' &&
      ['GLOBAL', 'UNIT', 'JURISDICTION'].includes(record.scopeType)
    ) {
      const authorisations = await this.database
        .select({
          unitId: gidcUnitMasters.id,
          services: associateAuthorisations.services,
        })
        .from(associateAuthorisations)
        .innerJoin(units, eq(units.id, associateAuthorisations.unitId))
        .innerJoin(
          gidcUnitMasters,
          eq(gidcUnitMasters.gidcUnitId, units.gidcUnitId),
        )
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
      for (const authorisation of authorisations) {
        unitIds.push(authorisation.unitId);
        authorisedUnitServices[authorisation.unitId] =
          authorisation.services as string[];
      }
    }

    const delegations =
      record.scopeType === 'JURISDICTION' && record.scopeId
        ? await this.database
            .select({
              fromUserId: officerDelegations.fromUserId,
              jurisdictionCode: officerDelegations.jurisdictionCode,
            })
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
    const jurisdictionRows = await this.database
      .select({
        id: gidcJurisdictions.id,
        code: gidcJurisdictions.code,
      })
      .from(gidcJurisdictions);
    const jurisdictionIdByCode = new Map(
      jurisdictionRows.map((jurisdiction) => [
        jurisdiction.code,
        jurisdiction.id,
      ]),
    );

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
      ...(record.subRole
        ? { subRole: record.subRole as UnitSubRole }
        : {}),
      ...(record.department
        ? { department: record.department as DepartmentCode }
        : record.subRole
          ? { department: defaultDepartmentForSubRole(record.subRole as UnitSubRole) }
          : {}),
      ...(record.role === 'UNIT'
        ? {
            unitPermissions: resolveUnitPermissions({
              role: 'UNIT',
              subRole: (record.subRole as UnitSubRole | null) ?? 'SIGNATORY',
              unitPermissions:
                (record.unitPermissions as UnitPermission[] | null) ?? undefined,
            }),
          }
        : {}),
      ...(record.scopeType === 'JURISDICTION' &&
      record.scopeId &&
      jurisdictionIdByCode.has(record.scopeId)
        ? { jurisdictionId: jurisdictionIdByCode.get(record.scopeId) }
        : {}),
    };

    return {
      user,
      roleGrantId: record.roleGrantId,
      scopeType: record.scopeType,
      scopeId: record.scopeId,
      authorisedUnitIds: [...new Set(unitIds)],
      authorisedUnitServices,
      delegatedFromUserIds: [
        ...new Set(delegations.map((delegation) => delegation.fromUserId)),
      ],
      delegatedJurisdictionIds: [
        ...new Set(
          delegations
            .map((delegation) =>
              jurisdictionIdByCode.get(delegation.jurisdictionCode),
            )
            .filter((jurisdictionId): jurisdictionId is string =>
              Boolean(jurisdictionId),
            ),
        ),
      ],
      ...(sessionUnit ? { unit: sessionUnit } : {}),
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
