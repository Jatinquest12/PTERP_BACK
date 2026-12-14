import { afterEach, describe, expect, it } from 'vitest';
import { AuditService } from '../common/audit.service.js';
import { StorageService } from '../common/storage.service.js';
import { AuthService } from './auth.service.js';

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
