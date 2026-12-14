import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { signSessionToken } from '../common/auth.guard.js';
import {
  ALL_UNIT_PERMISSIONS,
  DEFAULT_UNIT_PERMISSIONS,
  RBAC_MATRIX,
  defaultDepartmentForSubRole,
  hasUnitPermission,
  resolveUnitPermissions,
  sanitizeUser,
} from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  AssociateAuthorisation,
  DepartmentCode,
  OfficerDelegation,
  StakeholderRole,
  UnitPermission,
  UnitSubRole,
  UserAccount,
} from '../common/types.js';
import {
  AuthPersistenceService,
  hashPasswordScrypt,
  verifyPasswordScrypt,
} from './auth-persistence.service.js';
import {
  getDeploymentEnvironment,
  isDemoModeEnabled,
  isSimulationEnabled,
  requireSimulationEnabled,
} from '../common/runtime-config.js';
import { AUTH_OTP_PROVIDER, type OtpProvider } from './otp-provider.js';
import { DEMO_ACCOUNT_ROLES } from './demo-accounts.js';

@Injectable()
export class AuthService {
  private readonly pendingOtps = new Map<
    string,
    { otp: string; userId: string; expiresAt: number }
  >();
  private readonly legacyStorage?: StorageService;
  private readonly legacyAudit?: AuditService;

  constructor(
    storage?: StorageService,
    audit?: AuditService,
    private readonly authPersistence?: AuthPersistenceService,
    @Optional()
    @Inject(AUTH_OTP_PROVIDER)
    private readonly otpProvider?: OtpProvider,
  ) {
    this.legacyStorage = storage;
    this.legacyAudit = audit;
  }

  private get storage(): StorageService {
    if (!this.legacyStorage) {
      throw new ServiceUnavailableException(
        'Legacy business storage is unavailable in production authentication.',
      );
    }
    return this.legacyStorage;
  }

  private get audit(): AuditService {
    if (!this.legacyAudit) {
      throw new ServiceUnavailableException(
        'Legacy business audit storage is unavailable in production authentication.',
      );
    }
    return this.legacyAudit;
  }

  private get demoAuthEnabled(): boolean {
    if (!isDemoModeEnabled()) return false;

    const deploymentEnvironment = getDeploymentEnvironment();
    if (process.env.NODE_ENV === 'production') {
      return deploymentEnvironment === 'staging' && isSimulationEnabled();
    }

    return deploymentEnvironment !== 'production';
  }

  async listDemoPersonas() {
    if (!this.demoAuthEnabled) return [];

    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL demo authentication is unavailable.',
        );
      }
      return this.authPersistence.listDemoPersonas(DEMO_ACCOUNT_ROLES);
    }

    return Object.entries(DEMO_ACCOUNT_ROLES).flatMap(([username, role]) => {
      const user =
        this.storage.db.users.find(
          (candidate) =>
            candidate.username.toLowerCase() === username && candidate.active,
        ) ??
        (username === 'yadav@admin.com'
          ? undefined
          : this.storage.db.users.find(
              (candidate) => candidate.role === role && candidate.active,
            ));
      return user
        ? [
            {
              id: user.id,
              username,
              fullName: user.fullName,
              role: user.role,
              subRole: user.subRole,
              unitId: user.unitId,
              jurisdictionId: user.jurisdictionId,
              designation: user.designation,
            },
          ]
        : [];
    });
  }

  async initiateLogin(
    username: string,
    password: string,
    ipAddress = 'unknown',
  ) {
    const normalizedUsername = username.trim().toLowerCase();
    const isDemoAccount = Object.hasOwn(DEMO_ACCOUNT_ROLES, normalizedUsername);
    if (process.env.NODE_ENV === 'production') {
      if (isDemoAccount && !this.demoAuthEnabled) {
        throw new ServiceUnavailableException(
          'Demo authentication is disabled. Production demo accounts cannot sign in.',
        );
      }
      return this.initiateProductionLogin(username, password, ipAddress);
    }
    if (!this.demoAuthEnabled) {
      throw new ServiceUnavailableException(
        'Demo authentication is disabled. Configure a real OTP provider for non-demo sign-in.',
      );
    }

    const demoRole =
      DEMO_ACCOUNT_ROLES[normalizedUsername as keyof typeof DEMO_ACCOUNT_ROLES];
    const user =
      this.storage.db.users.find(
        (candidate) =>
          candidate.username.toLowerCase() === normalizedUsername &&
          candidate.active,
      ) ??
      (demoRole && normalizedUsername !== 'yadav@admin.com'
        ? this.storage.db.users.find(
            (candidate) => candidate.role === demoRole && candidate.active,
          )
        : undefined);
    if (!user && this.authPersistence) {
      return this.initiateProductionLogin(username, password, ipAddress);
    }
    if (!user) {
      throw new UnauthorizedException('Invalid user ID or password');
    }
    if (user.locked) {
      throw new ForbiddenException(
        'Account locked after repeated failed attempts. Contact Helpdesk.',
      );
    }
    const passwordMatches = user.password.startsWith('scrypt$')
      ? await verifyPasswordScrypt(password, user.password)
      : demoRole && normalizedUsername !== 'yadav@admin.com'
        ? password === 'admin1234'
        : user.password === password;
    if (!passwordMatches) {
      user.failedAttempts += 1;
      if (user.failedAttempts >= 5) {
        user.locked = true;
      }
      this.storage.db.loginActivities.unshift({
        id: `LOG-${Date.now()}`,
        userId: user.id,
        username: user.username,
        role: user.role,
        action: 'LOGIN_FAILED',
        ipAddress: '127.0.0.1',
        timestamp: new Date().toISOString(),
        details: `Invalid password attempt (${user.failedAttempts}/5)`,
      });
      this.storage.save();
      throw new UnauthorizedException('Invalid user ID or password');
    }

    user.failedAttempts = 0;
    const otp = '123456';
    const challengeId = `OTP-${Date.now()}`;
    this.pendingOtps.set(challengeId, {
      otp,
      userId: user.id,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    this.storage.db.loginActivities.unshift({
      id: `LOG-${Date.now()}`,
      userId: user.id,
      username: user.username,
      role: user.role,
      action: 'LOGIN_OTP_SENT',
      ipAddress: '127.0.0.1',
      timestamp: new Date().toISOString(),
      details: `2FA OTP dispatched to ${user.mobile.slice(0, 2)}XXXXXX${user.mobile.slice(-2)}`,
    });
    this.storage.save();

    return {
      challengeId,
      maskedMobile: `${user.mobile.slice(0, 2)}XXXXXX${user.mobile.slice(-2)}`,
      demoOtpHint: otp,
    };
  }

  async verifyOtpAndCreateSession(
    challengeId: string,
    otp: string,
    ipAddress = 'unknown',
  ) {
    if (
      process.env.NODE_ENV === 'production' ||
      (!this.pendingOtps.has(challengeId) && Boolean(this.authPersistence))
    ) {
      return this.verifyProductionOtpAndCreateSession(
        challengeId,
        otp,
        ipAddress,
      );
    }
    const challenge = this.pendingOtps.get(challengeId);
    if (!challenge || challenge.expiresAt < Date.now()) {
      throw new UnauthorizedException('OTP challenge expired or invalid');
    }

    if (challenge.otp !== otp.trim()) {
      throw new UnauthorizedException('Incorrect OTP');
    }
    this.pendingOtps.delete(challengeId);

    const user = this.storage.db.users.find((u) => u.id === challenge.userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    return this.buildSessionPayload(
      user,
      'LOGIN_SUCCESS',
      'Authenticated via Password + OTP 2FA',
    );
  }

  private async initiateProductionLogin(
    username: string,
    password: string,
    ipAddress: string,
  ) {
    if (!this.authPersistence) {
      throw new ServiceUnavailableException(
        'PostgreSQL authentication is unavailable.',
      );
    }
    const identity = await this.authPersistence.authenticatePassword(
      username,
      password,
      ipAddress,
    );
    if (!this.otpProvider) {
      await this.authPersistence.recordLoginActivity(
        identity.id,
        identity.username,
        identity.role,
        'LOGIN_FAILED',
        ipAddress,
        'Production OTP provider is not configured',
      );
      throw new ServiceUnavailableException(
        'Production OTP provider is not configured.',
      );
    }

    const challengeId = randomUUID();
    try {
      const delivery = await this.otpProvider.sendOtp({
        userId: identity.id,
        username: identity.username,
        mobile: identity.mobile,
        challengeId,
      });
      const persistedChallengeId =
        await this.authPersistence.createOtpChallenge(
          identity,
          challengeId,
          delivery.providerReference,
          delivery.expiresAt,
          ipAddress,
        );
      return {
        challengeId: persistedChallengeId,
        maskedMobile: `${identity.mobile.slice(0, 2)}XXXXXX${identity.mobile.slice(-2)}`,
        ...(delivery.simulationCode
          ? {
              simulationCode: delivery.simulationCode,
              simulated: true,
            }
          : {}),
      };
    } catch (error) {
      await this.authPersistence.recordLoginActivity(
        identity.id,
        identity.username,
        identity.role,
        'LOGIN_FAILED',
        ipAddress,
        'Production OTP provider could not issue a challenge',
      );
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        'Production OTP provider is unavailable.',
      );
    }
  }

  private async verifyProductionOtpAndCreateSession(
    challengeId: string,
    otp: string,
    ipAddress: string,
  ) {
    if (!this.authPersistence || !this.otpProvider) {
      throw new ServiceUnavailableException(
        'Production OTP authentication is unavailable.',
      );
    }
    const challenge =
      await this.authPersistence.getPendingOtpChallenge(challengeId);
    if (!challenge) {
      throw new UnauthorizedException('OTP challenge expired or invalid');
    }

    let verified = false;
    try {
      verified = await this.otpProvider.verifyOtp({
        providerReference: challenge.providerReference,
        otp,
      });
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(
        'Production OTP provider is unavailable.',
      );
    }
    if (!verified) {
      await this.authPersistence.recordOtpFailure(challenge.id, ipAddress);
      throw new UnauthorizedException('Incorrect OTP');
    }

    const session = await this.authPersistence.completeOtpChallenge(
      challenge.id,
      ipAddress,
    );
    const context = await this.authPersistence.resolveSession(session.token);
    if (!context) {
      throw new UnauthorizedException(
        'Authentication account is no longer active',
      );
    }
    return {
      token: session.token,
      user: sanitizeUser(context.user),
      permissions: RBAC_MATRIX[context.user.role],
      authorisedUnitIds: context.authorisedUnitIds,
      persistedSession: true,
      unit: context.unit,
    };
  }

  async demoSwitchSession(userId: string) {
    if (!this.demoAuthEnabled) {
      throw new ForbiddenException('Demo role switching is disabled.');
    }

    const user = this.storage.db.users.find((u) => u.id === userId && u.active);
    if (!user) {
      throw new NotFoundException('Demo persona not found');
    }
    return this.buildSessionPayload(
      user,
      'LOGIN_SUCCESS',
      'Authenticated via Role Evaluation Switcher',
    );
  }

  private async buildSessionPayload(
    user: UserAccount,
    action: 'LOGIN_SUCCESS',
    details: string,
  ) {
    user.lastLoginAt = new Date().toISOString();
    const token = signSessionToken(user.id);

    this.storage.db.loginActivities.unshift({
      id: `LOG-${Date.now()}`,
      userId: user.id,
      username: user.username,
      role: user.role,
      action,
      ipAddress: '127.0.0.1',
      timestamp: user.lastLoginAt,
      details,
    });
    this.storage.save();

    await this.audit.log({
      actorId: user.id,
      actorName: user.fullName,
      actorRole: user.role,
      action: 'USER_LOGIN',
      entityType: 'UserAccount',
      entityId: user.id,
      summary: `${user.fullName} (${user.role}) logged in`,
      source: 'AUTH_SERVICE',
    });

    const today = new Date().toISOString().slice(0, 10);
    const authorisedUnitIds =
      user.role === 'UNIT' && user.unitId
        ? [user.unitId]
        : user.role === 'ASSOCIATE'
          ? this.storage.db.associateAuthorisations
              .filter(
                (a) =>
                  a.associateUserId === user.id &&
                  a.status === 'ACTIVE' &&
                  a.validFrom <= today &&
                  a.validTo >= today,
              )
              .map((a) => a.unitId)
          : [];

    const unit = user.unitId
      ? this.storage.db.units.find((u) => u.id === user.unitId)
      : undefined;

    return {
      token,
      user: sanitizeUser(user),
      permissions: RBAC_MATRIX[user.role],
      authorisedUnitIds,
      persistedSession: false,
      unit,
    };
  }

  /**
   * UA-01: Unit self-registration using GIDC Unit ID, PAN, mobile & email verified by OTP
   */
  async registerUnitLogin(body: {
    gidcUnitId: string;
    pan: string;
    fullName: string;
    email: string;
    mobile: string;
    username: string;
    password: string;
  }) {
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL account registration is unavailable.',
        );
      }

      const { user, unitId } =
        await this.authPersistence.registerUnitLogin(body);
      await this.audit.log({
        actorId: user.id,
        actorName: user.fullName,
        actorRole: user.role,
        action: 'UNIT_LOGIN_REGISTERED',
        entityType: 'UnitMaster',
        entityId: unitId,
        summary: `Registered first-login account ${user.username} for unit ${unitId}`,
        source: 'SELF_REGISTRATION',
      });
      return {
        user: sanitizeUser(user),
        unit: { id: unitId },
        message: 'Unit login created and verified against GIDC Unit Master',
      };
    }

    const unit = this.storage.db.units.find(
      (u) =>
        u.gidcUnitId.toUpperCase() === body.gidcUnitId.trim().toUpperCase(),
    );
    if (!unit) {
      throw new NotFoundException(
        `GIDC Unit ID ${body.gidcUnitId} not found in GIDC Unit Master`,
      );
    }
    if (unit.pan.toUpperCase() !== body.pan.trim().toUpperCase()) {
      throw new BadRequestException(
        'PAN does not match GIDC Unit Master records',
      );
    }
    if (
      this.storage.db.users.some((u) => u.username === body.username.trim())
    ) {
      throw new BadRequestException('Username already taken');
    }

    unit.verifiedFirstLogin = true;
    const newUser: UserAccount = {
      id: `usr-${Date.now()}`,
      username: body.username.trim(),
      password: body.password,
      fullName: body.fullName.trim(),
      role: 'UNIT',
      subRole: 'SIGNATORY',
      unitId: unit.id,
      email: body.email.trim(),
      mobile: body.mobile.trim(),
      designation: 'Unit Authorised Signatory',
      active: true,
      locked: false,
      failedAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.storage.db.users.push(newUser);
    this.storage.save();

    await this.audit.log({
      actorId: newUser.id,
      actorName: newUser.fullName,
      actorRole: 'UNIT',
      action: 'UNIT_LOGIN_REGISTERED',
      entityType: 'UnitMaster',
      entityId: unit.id,
      summary: `Registered first-login account ${newUser.username} for ${unit.gidcUnitId} (unit master verified)`,
      source: 'SELF_REGISTRATION',
    });

    return {
      user: sanitizeUser(newUser),
      unit,
      message: 'Unit login created and verified against GIDC Unit Master',
    };
  }

  async registerDemoUnit(body: {
    name: string;
    code: string;
    email: string;
    password: string;
  }) {
    if (!this.demoAuthEnabled || !isSimulationEnabled()) {
      throw new ServiceUnavailableException(
        'Demo unit registration is only available in development or explicitly enabled staging simulation.',
      );
    }

    const name = body.name.trim().replace(/\s+/g, ' ');
    const code = body.code.trim().toUpperCase();
    const email = body.email.trim().toLowerCase();
    if (
      name.length < 2 ||
      name.length > 120 ||
      !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code) ||
      code.length > 64 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      body.password.length < 8 ||
      body.password.length > 128 ||
      !/[a-z]/.test(body.password) ||
      !/[A-Z]/.test(body.password) ||
      !/[0-9]/.test(body.password)
    ) {
      throw new BadRequestException('Demo unit registration details are invalid.');
    }

    if (this.authPersistence) {
      const { user, unitId, created } =
        await this.authPersistence.registerDemoUnit({
          name,
          code,
          email,
          password: body.password,
        });
      if (created) {
        await this.audit.log({
          actorId: user.id,
          actorName: user.fullName,
          actorRole: user.role,
          action: 'DEMO_UNIT_REGISTERED',
          entityType: 'UnitMaster',
          entityId: unitId,
          summary: `Created demo unit ${name} (${code})`,
          source: 'DEMO_SELF_REGISTRATION',
        });
      }
      return {
        user: sanitizeUser(user),
        unit: { id: unitId, name, code },
        created,
        message: created
          ? 'Demo unit registered successfully.'
          : 'This demo unit is already registered.',
      };
    }

    const matchingUnit = this.storage.db.units.find(
      (unit) =>
        unit.gidcUnitId.toUpperCase() === code ||
        unit.name.toLowerCase() === name.toLowerCase(),
    );
    const existingUser = this.storage.db.users.find(
      (user) => user.email.toLowerCase() === email,
    );
    if (matchingUnit || existingUser) {
      throw new ConflictException(
        'Unit name, code, or email is already registered.',
      );
    }

    const unitId = `DEMO-${randomUUID()}`;
    const now = new Date().toISOString();
    const fullName = `${name} Administrator`;
    const unit = {
      id: unitId,
      gidcUnitId: code,
      name,
      estateId: 'DEMO',
      plotNo: 'DEMO',
      jurisdictionId: 'DEMO',
      pan: 'ABCDE1234F',
      constitution: 'PROPRIETORSHIP' as const,
      registeredHeadcount: 0,
      address: 'Demo tenant; not a verified GIDC address.',
      bankAccountMasked: '****',
      ifsc: 'DEMO0000000',
      authorisedSignatoryName: fullName,
      authorisedSignatoryMobile: '0000000000',
      authorisedSignatoryEmail: email,
      verifiedFirstLogin: true,
      status: 'ACTIVE' as const,
    };
    const user: UserAccount = {
      id: randomUUID(),
      username: email,
      password: await hashPasswordScrypt(body.password),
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
      createdAt: now,
    };
    this.storage.db.units.push(unit);
    this.storage.db.users.push(user);
    this.storage.save();
    await this.audit.log({
      actorId: user.id,
      actorName: user.fullName,
      actorRole: user.role,
      action: 'DEMO_UNIT_REGISTERED',
      entityType: 'UnitMaster',
      entityId: unitId,
      summary: `Created demo unit ${name} (${code})`,
      source: 'DEMO_SELF_REGISTRATION',
    });
    return {
      user: sanitizeUser(user),
      unit: { id: unitId, name, code },
      created: true,
      message: 'Demo unit registered successfully.',
    };
  }

  /**
   * UA-02: Unit sub-users (payroll, accounts, signatory)
   */
  async listUsersForActor(auth: AuthenticatedContext) {
    if (process.env.NODE_ENV === 'production' && !this.authPersistence) {
      throw new ServiceUnavailableException(
        'PostgreSQL account directory is unavailable.',
      );
    }
    if (this.authPersistence) {
      const users = await this.authPersistence.listUsers(
        auth.user.role === 'UNIT' ? auth.user.unitId : undefined,
      );
      if (auth.user.role === 'UNIT') return users.map(sanitizeUser);
      if (
        [
          'SYSTEM_ADMIN',
          'LEADERSHIP_AUDITOR',
          'HELPDESK',
          'GIDC_ADMIN_OFFICER',
        ].includes(auth.user.role)
      ) {
        return users.map(sanitizeUser);
      }
      return [sanitizeUser(auth.user)];
    }
    if (auth.user.role === 'UNIT') {
      return this.storage.db.users
        .filter((u) => u.unitId === auth.user.unitId)
        .map(sanitizeUser);
    }
    if (
      [
        'SYSTEM_ADMIN',
        'LEADERSHIP_AUDITOR',
        'HELPDESK',
        'GIDC_ADMIN_OFFICER',
      ].includes(auth.user.role)
    ) {
      return this.storage.db.users.map(sanitizeUser);
    }
    return [sanitizeUser(auth.user)];
  }

  getUnitPermissionsCatalog() {
    return {
      departments: ['HR', 'ACCOUNTS', 'ADMIN'] as DepartmentCode[],
      subRoles: [
        'UNIT_ADMIN',
        'HR_ADMIN',
        'HR_EXECUTIVE',
        'HR_VIEWER',
        'ACCOUNTS_ADMIN',
        'ACCOUNTS_EXECUTIVE',
        'ACCOUNTS_VIEWER',
        'SIGNATORY',
        'PAYROLL_HR',
        'ACCOUNTS',
      ] as UnitSubRole[],
      permissions: ALL_UNIT_PERMISSIONS,
      defaultsBySubRole: DEFAULT_UNIT_PERMISSIONS,
    };
  }

  private assertCanManageUnitUsers(auth: AuthenticatedContext) {
    if (
      auth.user.role !== 'UNIT' ||
      !auth.user.unitId ||
      (!hasUnitPermission(auth.user, 'UNIT_USERS_MANAGE') &&
        !hasUnitPermission(auth.user, 'UNIT_ROLES_MANAGE'))
    ) {
      throw new ForbiddenException(
        'Only an authorised Unit Admin or signatory with user management permission can manage unit users',
      );
    }
  }

  async createSubUser(
    auth: AuthenticatedContext,
    body: {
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
  ) {
    this.assertCanManageUnitUsers(auth);
    if (process.env.NODE_ENV === 'production' && !this.authPersistence) {
      throw new ServiceUnavailableException(
        'PostgreSQL account provisioning is unavailable.',
      );
    }
    if (this.authPersistence) {
      const created = await this.authPersistence.createSubUser(auth.user, body);
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'SUB_USER_CREATED',
        entityType: 'UserAccount',
        entityId: created.user.id,
        summary: `Created sub-user ${created.user.username} (${created.user.subRole}, dept=${created.user.department}) for unit ${auth.user.unitId}`,
      });
      return {
        ...sanitizeUser(created.user),
        ...(created.credentialSetupToken
          ? { credentialSetupToken: created.credentialSetupToken }
          : {}),
        ...(created.expiresAt
          ? { credentialSetupExpiresAt: created.expiresAt.toISOString() }
          : {}),
      };
    }

    if (
      this.storage.db.users.some((u) => u.username === body.username.trim())
    ) {
      throw new BadRequestException('Username already exists');
    }

    const department =
      body.department ?? defaultDepartmentForSubRole(body.subRole);
    const unitPermissions = resolveUnitPermissions({
      role: 'UNIT',
      subRole: body.subRole,
      unitPermissions: body.permissions,
    });
    const password = body.password?.trim() || 'Password@123';
    if (password.length < 8) {
      throw new BadRequestException('Password must be at least 8 characters');
    }

    const subUser: UserAccount = {
      id: `usr-sub-${Date.now()}`,
      username: body.username.trim(),
      password: await hashPasswordScrypt(password),
      fullName: body.fullName.trim(),
      role: 'UNIT',
      subRole: body.subRole,
      department,
      unitPermissions,
      unitId: auth.user.unitId,
      email: body.email.trim().toLowerCase(),
      mobile: body.mobile.trim(),
      designation: body.designation.trim(),
      active: true,
      locked: false,
      failedAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.storage.db.users.push(subUser);
    this.storage.save();

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'SUB_USER_CREATED',
      entityType: 'UserAccount',
      entityId: subUser.id,
      summary: `Created sub-user ${subUser.username} (${subUser.subRole}) for unit ${auth.user.unitId}`,
    });

    return sanitizeUser(subUser);
  }

  async updateSubUser(
    auth: AuthenticatedContext,
    userId: string,
    body: {
      fullName?: string;
      email?: string;
      mobile?: string;
      designation?: string;
      subRole?: UnitSubRole;
      department?: DepartmentCode;
      permissions?: UnitPermission[];
    },
  ) {
    this.assertCanManageUnitUsers(auth);
    if (body.permissions !== undefined || body.subRole !== undefined) {
      if (!hasUnitPermission(auth.user, 'UNIT_ROLES_MANAGE')) {
        throw new ForbiddenException(
          'Missing UNIT_ROLES_MANAGE permission to change roles or permissions',
        );
      }
    }
    if (this.authPersistence) {
      const updated = await this.authPersistence.updateSubUser(
        auth.user,
        userId,
        body,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'SUB_USER_UPDATED',
        entityType: 'UserAccount',
        entityId: userId,
        summary: `Updated unit user ${updated.username} (${updated.subRole}, dept=${updated.department})`,
      });
      return sanitizeUser(updated);
    }
    const target = this.storage.db.users.find(
      (u) => u.id === userId && u.role === 'UNIT' && u.unitId === auth.user.unitId,
    );
    if (!target) {
      throw new NotFoundException('Unit user not found in your industrial unit');
    }
    if (body.fullName !== undefined) target.fullName = body.fullName.trim();
    if (body.email !== undefined) target.email = body.email.trim().toLowerCase();
    if (body.mobile !== undefined) target.mobile = body.mobile.trim();
    if (body.designation !== undefined) {
      target.designation = body.designation.trim();
    }
    if (body.subRole !== undefined) target.subRole = body.subRole;
    if (body.department !== undefined) {
      target.department = body.department;
    } else if (body.subRole !== undefined) {
      target.department = defaultDepartmentForSubRole(body.subRole);
    }
    target.unitPermissions = resolveUnitPermissions({
      role: 'UNIT',
      subRole: target.subRole ?? 'SIGNATORY',
      unitPermissions:
        body.permissions !== undefined ? body.permissions : target.unitPermissions,
    });
    this.storage.save();
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'SUB_USER_UPDATED',
      entityType: 'UserAccount',
      entityId: userId,
      summary: `Updated unit user ${target.username} (${target.subRole})`,
    });
    return sanitizeUser(target);
  }

  async setSubUserStatus(
    auth: AuthenticatedContext,
    userId: string,
    active: boolean,
  ) {
    this.assertCanManageUnitUsers(auth);
    if (this.authPersistence) {
      const result = await this.authPersistence.setSubUserStatus(
        auth.user,
        userId,
        active,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: active ? 'SUB_USER_ACTIVATED' : 'SUB_USER_DEACTIVATED',
        entityType: 'UserAccount',
        entityId: userId,
        summary: `${active ? 'Activated' : 'Deactivated'} unit user ${result.username}`,
      });
      return result;
    }
    if (auth.user.id === userId && !active) {
      throw new BadRequestException(
        'You cannot deactivate your own active Unit Admin account.',
      );
    }
    const target = this.storage.db.users.find(
      (u) => u.id === userId && u.role === 'UNIT' && u.unitId === auth.user.unitId,
    );
    if (!target) {
      throw new NotFoundException('Unit user not found in your industrial unit');
    }
    target.active = active;
    this.storage.save();
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: active ? 'SUB_USER_ACTIVATED' : 'SUB_USER_DEACTIVATED',
      entityType: 'UserAccount',
      entityId: userId,
      summary: `${active ? 'Activated' : 'Deactivated'} unit user ${target.username}`,
    });
    return { userId, username: target.username, active };
  }

  async resetSubUserPassword(
    auth: AuthenticatedContext,
    userId: string,
    newPassword?: string,
  ) {
    this.assertCanManageUnitUsers(auth);
    if (this.authPersistence) {
      const result = await this.authPersistence.resetSubUserPassword(
        auth.user,
        userId,
        newPassword,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'SUB_USER_PASSWORD_RESET',
        entityType: 'UserAccount',
        entityId: userId,
        summary: `Reset password for unit user ${result.username}`,
      });
      return result;
    }
    const target = this.storage.db.users.find(
      (u) => u.id === userId && u.role === 'UNIT' && u.unitId === auth.user.unitId,
    );
    if (!target) {
      throw new NotFoundException('Unit user not found in your industrial unit');
    }
    const pwd = newPassword?.trim() || 'Password@123';
    if (pwd.length < 8) {
      throw new BadRequestException('Password must be at least 8 characters');
    }
    target.password = await hashPasswordScrypt(pwd);
    target.locked = false;
    target.failedAttempts = 0;
    target.active = true;
    this.storage.save();
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'SUB_USER_PASSWORD_RESET',
      entityType: 'UserAccount',
      entityId: userId,
      summary: `Reset password for unit user ${target.username}`,
    });
    return { resetMode: 'PASSWORD', username: target.username, active: true };
  }

  /**
   * UA-03: Associate Authorisation lifecycle
   */
  async listAssociateAuthorisations(auth: AuthenticatedContext) {
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL authorisation records are unavailable.',
        );
      }
      return this.authPersistence.listAssociateAuthorisations({
        ...(auth.user.role === 'UNIT'
          ? { unitMasterId: auth.user.unitId }
          : {}),
        ...(auth.user.role === 'ASSOCIATE'
          ? { associateUserId: auth.user.id }
          : {}),
      });
    }
    if (auth.user.role === 'UNIT') {
      return this.storage.db.associateAuthorisations.filter(
        (a) => a.unitId === auth.user.unitId,
      );
    }
    if (auth.user.role === 'ASSOCIATE') {
      return this.storage.db.associateAuthorisations.filter(
        (a) => a.associateUserId === auth.user.id,
      );
    }
    return this.storage.db.associateAuthorisations;
  }

  async requestAssociateAuthorisation(
    auth: AuthenticatedContext,
    body: {
      unitId: string;
      services: AssociateAuthorisation['services'];
      validFrom: string;
      validTo: string;
    },
  ) {
    if (auth.user.role !== 'ASSOCIATE') {
      throw new ForbiddenException(
        'Only an Associate can request authorisation from a unit',
      );
    }
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL authorisation records are unavailable.',
        );
      }
      const record = await this.authPersistence.requestAssociateAuthorisation(
        auth.user,
        body,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'ASSOCIATE_AUTH_REQUESTED',
        entityType: 'AssociateAuthorisation',
        entityId: record.id,
        summary: `Requested authorisation for ${record.unitId} (${body.services.join(', ')})`,
      });
      return record;
    }
    const unit = this.storage.db.units.find(
      (u) => u.id === body.unitId || u.gidcUnitId === body.unitId,
    );
    if (!unit) {
      throw new NotFoundException('Target unit not found');
    }
    const record: AssociateAuthorisation = {
      id: `AUTH-${Date.now()}`,
      unitId: unit.id,
      associateUserId: auth.user.id,
      associateName: auth.user.fullName,
      services: body.services,
      validFrom: body.validFrom,
      validTo: body.validTo,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };
    this.storage.db.associateAuthorisations.unshift(record);
    this.storage.save();

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'ASSOCIATE_AUTH_REQUESTED',
      entityType: 'AssociateAuthorisation',
      entityId: record.id,
      summary: `Requested authorisation for ${unit.gidcUnitId} (${body.services.join(', ')})`,
    });
    return record;
  }

  async approveOrRevokeAuthorisation(
    auth: AuthenticatedContext,
    id: string,
    decision: 'APPROVE' | 'REVOKE',
    eSignRef?: string,
  ) {
    if (decision === 'APPROVE') requireSimulationEnabled('e-sign');
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL authorisation records are unavailable.',
        );
      }
      const record = await this.authPersistence.decideAssociateAuthorisation(
        auth.user,
        id,
        decision,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action:
          decision === 'APPROVE'
            ? 'ASSOCIATE_AUTH_APPROVED'
            : 'ASSOCIATE_AUTH_REVOKED',
        entityType: 'AssociateAuthorisation',
        entityId: record.id,
        summary: `${decision} associate authorisation for ${record.associateName} (${record.unitId})`,
        source: decision === 'APPROVE' ? 'SIMULATED_ESIGN' : 'WEB_PORTAL',
      });
      return record;
    }
    const record = this.storage.db.associateAuthorisations.find(
      (a) => a.id === id,
    );
    if (!record) {
      throw new NotFoundException('Authorisation record not found');
    }
    if (auth.user.role !== 'UNIT' || auth.user.unitId !== record.unitId) {
      throw new ForbiddenException(
        'Only the owning Unit may approve or revoke associate authorisation',
      );
    }

    if (decision === 'APPROVE') {
      record.status = 'ACTIVE';
      record.approvedBy = auth.user.id;
      record.approvedAt = new Date().toISOString();
      record.eSignRef = eSignRef ?? `ESIGN-OTP-${Date.now()}`;
    } else {
      record.status = 'REVOKED';
      record.revokedAt = new Date().toISOString();
    }
    this.storage.save();

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action:
        decision === 'APPROVE'
          ? 'ASSOCIATE_AUTH_APPROVED'
          : 'ASSOCIATE_AUTH_REVOKED',
      entityType: 'AssociateAuthorisation',
      entityId: record.id,
      summary: `${decision} associate authorisation for ${record.associateName} (${record.unitId})`,
      source: 'AADHAAR_ESIGN',
    });

    return record;
  }

  /**
   * UA-06: Officer delegation to named substitute for date range
   */
  async listDelegations(auth: AuthenticatedContext) {
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL delegation records are unavailable.',
        );
      }
      return this.authPersistence.listDelegations(auth.user);
    }
    return this.storage.db.officerDelegations;
  }

  async listDelegationCandidates(auth: AuthenticatedContext) {
    const allowedOfficerRoles: StakeholderRole[] = [
      'PT_OFFICER',
      'APPELLATE_AUTHORITY',
      'GIDC_ADMIN_OFFICER',
      'ACCOUNTS_OFFICER',
    ];
    if (
      !allowedOfficerRoles.includes(auth.user.role) ||
      !auth.user.jurisdictionId
    ) {
      throw new ForbiddenException(
        'Delegation candidates are available to jurisdiction-scoped officers only',
      );
    }
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL delegation candidates are unavailable.',
        );
      }
      return this.authPersistence.listDelegationCandidates(auth.user);
    }
    return this.storage.db.users
      .filter(
        (user) =>
          user.active &&
          user.id !== auth.user.id &&
          user.role === auth.user.role &&
          user.jurisdictionId === auth.user.jurisdictionId,
      )
      .map(({ id, fullName, designation }) => ({ id, fullName, designation }));
  }

  async createDelegation(
    auth: AuthenticatedContext,
    body: {
      toUserId: string;
      validFrom: string;
      validTo: string;
      reason: string;
    },
  ) {
    const allowedOfficerRoles: StakeholderRole[] = [
      'PT_OFFICER',
      'APPELLATE_AUTHORITY',
      'GIDC_ADMIN_OFFICER',
      'ACCOUNTS_OFFICER',
      'SYSTEM_ADMIN',
    ];
    if (!allowedOfficerRoles.includes(auth.user.role)) {
      throw new ForbiddenException(
        'Only officers/admins can delegate authority',
      );
    }
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL delegation records are unavailable.',
        );
      }
      const delegation = await this.authPersistence.createDelegation(
        auth.user,
        body,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'OFFICER_DELEGATION_CREATED',
        entityType: 'OfficerDelegation',
        entityId: delegation.id,
        summary: `Delegated ${auth.user.role} authority to ${delegation.toUserName} (${delegation.validFrom} to ${delegation.validTo})`,
      });
      return delegation;
    }
    const target = this.storage.db.users.find(
      (u) => u.id === body.toUserId && u.active,
    );
    if (!target) {
      throw new NotFoundException('Substitute officer not found');
    }

    const del: OfficerDelegation = {
      id: `DEL-${Date.now()}`,
      fromUserId: auth.user.id,
      fromUserName: auth.user.fullName,
      toUserId: target.id,
      toUserName: target.fullName,
      role: auth.user.role,
      jurisdictionId: auth.user.jurisdictionId,
      validFrom: body.validFrom,
      validTo: body.validTo,
      reason: body.reason,
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
    };
    this.storage.db.officerDelegations.unshift(del);
    this.storage.save();

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'OFFICER_DELEGATION_CREATED',
      entityType: 'OfficerDelegation',
      entityId: del.id,
      summary: `Delegated ${auth.user.role} authority to ${target.fullName} (${body.validFrom} to ${body.validTo})`,
    });

    return del;
  }

  /**
   * UA-07 & UA-08: Login history & controlled access recovery
   */
  async listLoginHistory(auth: AuthenticatedContext) {
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL login history is unavailable.',
        );
      }
      const all = ['SYSTEM_ADMIN', 'LEADERSHIP_AUDITOR', 'HELPDESK'].includes(
        auth.user.role,
      );
      return this.authPersistence.listLoginHistory(
        all ? undefined : auth.user.id,
      );
    }
    if (
      ['SYSTEM_ADMIN', 'LEADERSHIP_AUDITOR', 'HELPDESK'].includes(
        auth.user.role,
      )
    ) {
      return this.storage.db.loginActivities;
    }
    return this.storage.db.loginActivities.filter(
      (l) => l.userId === auth.user.id,
    );
  }

  async unlockOrResetAccess(
    auth: AuthenticatedContext,
    userId: string,
    reason: string,
  ) {
    if (!['SYSTEM_ADMIN', 'HELPDESK'].includes(auth.user.role)) {
      throw new ForbiddenException(
        'Only System Admin or Helpdesk can perform controlled access recovery',
      );
    }
    if (process.env.NODE_ENV === 'production') {
      if (!this.authPersistence) {
        throw new ServiceUnavailableException(
          'PostgreSQL account recovery is unavailable.',
        );
      }
      const recovery = await this.authPersistence.recoverAccess(
        userId,
        auth.user,
        reason,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'ACCESS_RECOVERY_EXECUTED',
        entityType: 'UserAccount',
        entityId: userId,
        summary: `Controlled access recovery for ${recovery.username}: ${reason}`,
      });
      return recovery;
    }
    const user = this.storage.db.users.find((u) => u.id === userId);
    if (!user) {
      throw new NotFoundException('User account not found');
    }
    user.locked = false;
    user.failedAttempts = 0;
    user.password = 'Password@123';

    this.storage.db.loginActivities.unshift({
      id: `LOG-${Date.now()}`,
      userId: user.id,
      username: user.username,
      role: user.role,
      action: 'ACCESS_RECOVERY',
      ipAddress: '127.0.0.1',
      timestamp: new Date().toISOString(),
      details: `Unlocked & reset temporary credentials by ${auth.user.fullName}: ${reason}`,
    });
    this.storage.save();

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'ACCESS_RECOVERY_EXECUTED',
      entityType: 'UserAccount',
      entityId: user.id,
      summary: `Controlled access recovery for ${user.username}: ${reason}`,
    });

    return { unlocked: true, username: user.username };
  }
}
