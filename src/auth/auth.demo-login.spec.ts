import { afterEach, describe, expect, it } from 'vitest';
import { AuditService } from '../common/audit.service.js';
import { StorageService } from '../common/storage.service.js';
import type { AuthPersistenceService } from './auth-persistence.service.js';
import { AuthService } from './auth.service.js';
import type { OtpProvider } from './otp-provider.js';

const originalNodeEnv = process.env.NODE_ENV;
const originalDemoAuthEnabled = process.env.PTERP_DEMO_AUTH_ENABLED;
const originalDeploymentEnvironment = process.env.PTERP_DEPLOYMENT_ENV;
const originalSimulationMode = process.env.PTERP_SIMULATION_MODE;

const demoAccounts = [
  ['unit@admin.com', 'UNIT'],
  ['associate@admin.com', 'ASSOCIATE'],
  ['pto@admin.com', 'PT_OFFICER'],
  ['appeal@admin.com', 'APPELLATE_AUTHORITY'],
  ['gidc@admin.com', 'GIDC_ADMIN_OFFICER'],
  ['accounts@admin.com', 'ACCOUNTS_OFFICER'],
  ['auditor@admin.com', 'LEADERSHIP_AUDITOR'],
  ['sysadmin@admin.com', 'SYSTEM_ADMIN'],
  ['helpdesk@admin.com', 'HELPDESK'],
] as const;

function createAuthService(): AuthService {
  const storage = new StorageService();
  return new AuthService(storage, new AuditService(storage));
}

afterEach(() => {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }

  if (originalDemoAuthEnabled === undefined) {
    delete process.env.PTERP_DEMO_AUTH_ENABLED;
  } else {
    process.env.PTERP_DEMO_AUTH_ENABLED = originalDemoAuthEnabled;
  }

  if (originalDeploymentEnvironment === undefined) {
    delete process.env.PTERP_DEPLOYMENT_ENV;
  } else {
    process.env.PTERP_DEPLOYMENT_ENV = originalDeploymentEnvironment;
  }

  if (originalSimulationMode === undefined) {
    delete process.env.PTERP_SIMULATION_MODE;
  } else {
    process.env.PTERP_SIMULATION_MODE = originalSimulationMode;
  }
});

describe('AuthService demo logins', () => {
  it('registers a demo unit, hashes its password, and supports the two-step login', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    const storage = new StorageService();
    const authService = new AuthService(storage, new AuditService(storage));

    const registration = await authService.registerDemoUnit({
      name: 'Yadav Construction',
      code: 'yadav-construction',
      email: 'yadav@admin.com',
      password: 'Yadav1234',
    });
    const storedUser = storage.db.users.find(
      (user) => user.email === 'yadav@admin.com',
    );

    expect(registration).toMatchObject({
      created: true,
      unit: { name: 'Yadav Construction', code: 'YADAV-CONSTRUCTION' },
    });
    expect(storedUser?.password).toMatch(/^scrypt\$/);
    expect(storedUser?.password).not.toContain('Yadav1234');

    const challenge = await authService.initiateLogin(
      'yadav@admin.com',
      'Yadav1234',
    );
    const session = await authService.verifyOtpAndCreateSession(
      challenge.challengeId,
      '123456',
    );

    expect(session.user).toMatchObject({
      email: 'yadav@admin.com',
      role: 'UNIT',
      unitId: registration.unit.id,
    });
  });

  it('rejects duplicate demo unit identifiers and emails', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    const storage = new StorageService();
    const authService = new AuthService(storage, new AuditService(storage));
    const registration = {
      name: 'Yadav Construction',
      code: 'YADAV-CONSTRUCTION',
      email: 'yadav@admin.com',
      password: 'Yadav1234',
    };

    await authService.registerDemoUnit(registration);
    await expect(
      authService.registerDemoUnit(registration),
    ).rejects.toThrow('Unit name, code, or email is already registered.');
    await expect(
      authService.registerDemoUnit({
        ...registration,
        name: 'Another Unit',
      }),
    ).rejects.toThrow('Unit name, code, or email is already registered.');
    await expect(
      authService.registerDemoUnit({
        ...registration,
        code: 'ANOTHER-UNIT',
        name: 'Another Unit',
      }),
    ).rejects.toThrow('Unit name, code, or email is already registered.');
  });

  it('authenticates each demo role with the shared demo password and OTP', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';

    for (const [email, expectedRole] of demoAccounts) {
      const authService = createAuthService();
      const challenge = await authService.initiateLogin(email, 'admin1234');
      const session = await authService.verifyOtpAndCreateSession(
        challenge.challengeId,
        '123456',
      );

      expect(challenge.demoOtpHint).toBe('123456');
      expect(session.user.role).toBe(expectedRole);
    }
  });

  it('does not alias Yadav to the generic local unit demo account', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    const authService = createAuthService();

    await expect(authService.listDemoPersonas()).resolves.not.toContainEqual(
      expect.objectContaining({ username: 'yadav@admin.com' }),
    );
    await expect(
      authService.initiateLogin('yadav@admin.com', 'admin1234'),
    ).rejects.toThrow('Invalid user ID or password');
  });

  it('authenticates PostgreSQL-backed demo units in local mode', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    process.env.PTERP_SIMULATION_MODE = 'true';

    const user = {
      id: 'yadav-user-id',
      username: 'yadav@admin.com',
      password: '',
      fullName: 'Yadav Construction Administrator',
      role: 'UNIT' as const,
      subRole: 'SIGNATORY' as const,
      unitId: 'yadav-unit-id',
      email: 'yadav@admin.com',
      mobile: '+15555550100',
      designation: 'Demo Unit Administrator',
      active: true,
      locked: false,
      failedAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    const challenge = {
      id: 'persisted-otp-challenge',
      providerReference: 'yadav-demo:provider-challenge',
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      mobile: user.mobile,
      role: user.role,
      roleGrantId: 'unit-role-grant',
    };
    const context = {
      user,
      roleGrantId: challenge.roleGrantId,
      scopeType: 'UNIT',
      scopeId: user.unitId,
      authorisedUnitIds: [user.unitId],
      authorisedUnitServices: {},
      delegatedFromUserIds: [],
      delegatedJurisdictionIds: [],
    };
    const persistence = {
      authenticatePassword: async () => ({
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        mobile: user.mobile,
        role: user.role,
        roleGrantId: challenge.roleGrantId,
      }),
      createOtpChallenge: async () => challenge.id,
      getPendingOtpChallenge: async () => challenge,
      completeOtpChallenge: async () => ({ token: 'persisted-session-token' }),
      resolveSession: async () => context,
    };
    const provider: OtpProvider = {
      sendOtp: async () => ({
        providerReference: challenge.providerReference,
        expiresAt: new Date(Date.now() + 60_000),
        simulationCode: '123456',
      }),
      verifyOtp: async ({ otp }) => otp === '123456',
    };
    const storage = new StorageService();
    const authService = new AuthService(
      storage,
      new AuditService(storage),
      persistence as unknown as AuthPersistenceService,
      provider,
    );

    const login = await authService.initiateLogin(
      'yadav@admin.com',
      'Yadav1234',
    );
    const session = await authService.verifyOtpAndCreateSession(
      login.challengeId,
      '123456',
    );

    expect(login).toMatchObject({
      challengeId: challenge.id,
      simulationCode: '123456',
      simulated: true,
    });
    expect(session).toMatchObject({
      token: 'persisted-session-token',
      user: { username: 'yadav@admin.com', unitId: 'yadav-unit-id' },
      authorisedUnitIds: ['yadav-unit-id'],
      persistedSession: true,
    });
  });

  it('does not expose demo accounts or accept demo credentials when disabled', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    delete process.env.PTERP_DEMO_AUTH_ENABLED;
    const authService = createAuthService();

    await expect(authService.listDemoPersonas()).resolves.toEqual([]);
    await expect(
      authService.initiateLogin('unit@admin.com', 'admin1234'),
    ).rejects.toThrow('Demo authentication is disabled.');
  });

  it('keeps demo credentials disabled in production even when explicitly enabled', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'production';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    const authService = createAuthService();
    process.env.NODE_ENV = 'production';

    await expect(authService.listDemoPersonas()).resolves.toEqual([]);
    await expect(
      authService.initiateLogin('unit@admin.com', 'admin1234'),
    ).rejects.toThrow('Demo authentication is disabled.');
  });
});
