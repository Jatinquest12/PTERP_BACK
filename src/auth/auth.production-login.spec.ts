import { ServiceUnavailableException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthPersistenceService } from './auth-persistence.service.js';
import { AuthService } from './auth.service.js';
import type { OtpProvider } from './otp-provider.js';

const originalNodeEnv = process.env.NODE_ENV;
const originalDeploymentEnvironment = process.env.PTERP_DEPLOYMENT_ENV;
const originalDemoAuthEnabled = process.env.PTERP_DEMO_AUTH_ENABLED;
const originalSimulationMode = process.env.PTERP_SIMULATION_MODE;

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalDeploymentEnvironment === undefined) {
    delete process.env.PTERP_DEPLOYMENT_ENV;
  } else {
    process.env.PTERP_DEPLOYMENT_ENV = originalDeploymentEnvironment;
  }
  if (originalDemoAuthEnabled === undefined) {
    delete process.env.PTERP_DEMO_AUTH_ENABLED;
  } else {
    process.env.PTERP_DEMO_AUTH_ENABLED = originalDemoAuthEnabled;
  }
  if (originalSimulationMode === undefined) {
    delete process.env.PTERP_SIMULATION_MODE;
  } else {
    process.env.PTERP_SIMULATION_MODE = originalSimulationMode;
  }
});

describe('production password and OTP flow', () => {
  const identity = {
    id: '00000000-0000-4000-8000-000000000001',
    username: 'operator@example.test',
    fullName: 'Production Operator',
    mobile: '+15555550123',
    role: 'SYSTEM_ADMIN' as const,
    roleGrantId: '00000000-0000-4000-8000-000000000002',
  };

  it('fails closed without an OTP provider and does not return an OTP', async () => {
    process.env.NODE_ENV = 'production';
    const persistence = {
      authenticatePassword: vi.fn().mockResolvedValue(identity),
      recordLoginActivity: vi.fn().mockResolvedValue(undefined),
    };
    const service = new AuthService(
      undefined,
      undefined,
      persistence as unknown as AuthPersistenceService,
    );

    await expect(
      service.initiateLogin(identity.username, 'correct-password'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(persistence.authenticatePassword).toHaveBeenCalledWith(
      identity.username,
      'correct-password',
      'unknown',
    );
    expect(persistence.recordLoginActivity).toHaveBeenCalledWith(
      identity.id,
      identity.username,
      identity.role,
      'LOGIN_FAILED',
      'unknown',
      'Production OTP provider is not configured',
    );
  });

  it('uses the configured provider and never exposes or echoes the OTP value', async () => {
    process.env.NODE_ENV = 'production';
    const challenge = {
      id: '00000000-0000-4000-8000-000000000003',
      providerReference: 'opaque-provider-reference',
      userId: identity.id,
      username: identity.username,
      fullName: identity.fullName,
      mobile: identity.mobile,
      role: identity.role,
      roleGrantId: identity.roleGrantId,
    };
    const context = {
      user: {
        ...identity,
        password: '',
        email: 'operator@example.test',
        designation: 'Officer',
        active: true,
        locked: false,
        failedAttempts: 0,
        createdAt: new Date().toISOString(),
      },
      authorisedUnitIds: [],
    };
    const persistence = {
      authenticatePassword: vi.fn().mockResolvedValue(identity),
      createOtpChallenge: vi.fn().mockResolvedValue(challenge.id),
      getPendingOtpChallenge: vi.fn().mockResolvedValue(challenge),
      completeOtpChallenge: vi.fn().mockResolvedValue({
        token: 'opaque-session-token',
      }),
      resolveSession: vi.fn().mockResolvedValue(context),
    };
    const provider: OtpProvider = {
      sendOtp: vi.fn().mockResolvedValue({
        providerReference: challenge.providerReference,
        expiresAt: new Date(Date.now() + 60_000),
      }),
      verifyOtp: vi.fn().mockResolvedValue(true),
    };
    const service = new AuthService(
      undefined,
      undefined,
      persistence as unknown as AuthPersistenceService,
      provider,
    );

    const login = await service.initiateLogin(
      identity.username,
      'correct-password',
    );
    expect(login).toEqual({
      challengeId: challenge.id,
      maskedMobile: '+1XXXXXX23',
    });
    expect(login).not.toHaveProperty('otp');
    expect(login).not.toHaveProperty('demoOtpHint');

    const verified = await service.verifyOtpAndCreateSession(
      challenge.id,
      'user-supplied-otp',
    );
    expect(provider.verifyOtp).toHaveBeenCalledWith({
      providerReference: challenge.providerReference,
      otp: 'user-supplied-otp',
    });
    expect(verified).toMatchObject({
      token: 'opaque-session-token',
      user: { id: identity.id, role: identity.role },
      authorisedUnitIds: [],
    });
  });

  it('allows PostgreSQL-backed demo login only in explicitly enabled staging simulation', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    process.env.PTERP_SIMULATION_MODE = 'true';

    const demoIdentity = { ...identity, username: 'sysadmin@admin.com' };
    const persistence = {
      authenticatePassword: vi.fn().mockResolvedValue(demoIdentity),
      createOtpChallenge: vi.fn().mockResolvedValue('demo-otp-challenge'),
    };
    const provider: OtpProvider = {
      sendOtp: vi.fn().mockResolvedValue({
        providerReference: 'demo-provider-reference',
        expiresAt: new Date(Date.now() + 60_000),
        simulationCode: '123456',
      }),
      verifyOtp: vi.fn(),
    };
    const service = new AuthService(
      undefined,
      undefined,
      persistence as unknown as AuthPersistenceService,
      provider,
    );

    await expect(
      service.initiateLogin(demoIdentity.username, 'admin1234'),
    ).resolves.toMatchObject({
      challengeId: 'demo-otp-challenge',
      simulationCode: '123456',
      simulated: true,
    });
    expect(persistence.authenticatePassword).toHaveBeenCalledWith(
      demoIdentity.username,
      'admin1234',
      'unknown',
    );
  });

  it('lists seeded PostgreSQL demo personas only in staging simulation', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    process.env.PTERP_SIMULATION_MODE = 'true';

    const personas = [
      {
        id: identity.id,
        username: 'sysadmin@admin.com',
        fullName: 'Demo System Administrator',
        role: 'SYSTEM_ADMIN',
        designation: 'Prototype System Administrator',
      },
    ];
    const persistence = {
      listDemoPersonas: vi.fn().mockResolvedValue(personas),
    };
    const service = new AuthService(
      undefined,
      undefined,
      persistence as unknown as AuthPersistenceService,
    );

    await expect(service.listDemoPersonas()).resolves.toEqual(personas);
    expect(persistence.listDemoPersonas).toHaveBeenCalledOnce();
  });

  it('continues to block production demo login without staging simulation', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PTERP_DEPLOYMENT_ENV = 'production';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    process.env.PTERP_SIMULATION_MODE = 'true';

    const persistence = {
      authenticatePassword: vi.fn(),
    };
    const service = new AuthService(
      undefined,
      undefined,
      persistence as unknown as AuthPersistenceService,
    );

    await expect(
      service.initiateLogin('sysadmin@admin.com', 'admin1234'),
    ).rejects.toThrow('Demo authentication is disabled.');
    expect(persistence.authenticatePassword).not.toHaveBeenCalled();
  });
});
