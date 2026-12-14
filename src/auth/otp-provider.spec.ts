import { afterEach, describe, expect, it } from 'vitest';
import { YADAV_DEMO_ACCOUNT_ID } from './demo-accounts.js';
import { SimulatedOtpProvider } from './otp-provider.js';

const originalDeploymentEnvironment = process.env.PTERP_DEPLOYMENT_ENV;
const originalNodeEnvironment = process.env.NODE_ENV;
const originalSimulationMode = process.env.PTERP_SIMULATION_MODE;
const originalSimulationSecret = process.env.PTERP_SIMULATION_SECRET;
const originalDemoAuthEnabled = process.env.PTERP_DEMO_AUTH_ENABLED;
const originalDemoMode = process.env.DEMO_MODE;
const originalYadavDemoOtp = process.env.PTERP_YADAV_DEMO_OTP;

afterEach(() => {
  if (originalDeploymentEnvironment === undefined)
    delete process.env.PTERP_DEPLOYMENT_ENV;
  else process.env.PTERP_DEPLOYMENT_ENV = originalDeploymentEnvironment;
  if (originalNodeEnvironment === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnvironment;
  if (originalSimulationMode === undefined)
    delete process.env.PTERP_SIMULATION_MODE;
  else process.env.PTERP_SIMULATION_MODE = originalSimulationMode;
  if (originalSimulationSecret === undefined)
    delete process.env.PTERP_SIMULATION_SECRET;
  else process.env.PTERP_SIMULATION_SECRET = originalSimulationSecret;
  if (originalDemoAuthEnabled === undefined)
    delete process.env.PTERP_DEMO_AUTH_ENABLED;
  else process.env.PTERP_DEMO_AUTH_ENABLED = originalDemoAuthEnabled;
  if (originalDemoMode === undefined) delete process.env.DEMO_MODE;
  else process.env.DEMO_MODE = originalDemoMode;
  if (originalYadavDemoOtp === undefined)
    delete process.env.PTERP_YADAV_DEMO_OTP;
  else process.env.PTERP_YADAV_DEMO_OTP = originalYadavDemoOtp;
});

describe('SimulatedOtpProvider', () => {
  it('delivers a verifiable six-digit code only in explicitly enabled staging', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    process.env.PTERP_SIMULATION_MODE = 'true';
    process.env.PTERP_SIMULATION_SECRET =
      'test-secret-with-more-than-32-characters';

    const provider = new SimulatedOtpProvider();
    const challenge = await provider.sendOtp({
      userId: 'user-id',
      mobile: '+15555550100',
      challengeId: 'challenge-id',
    });

    const simulationCode = challenge.simulationCode;
    expect(simulationCode).toMatch(/^\d{6}$/);
    if (!simulationCode) throw new Error('Simulation code was not returned.');
    await expect(
      provider.verifyOtp({
        providerReference: challenge.providerReference,
        otp: simulationCode,
      }),
    ).resolves.toBe(true);
    await expect(
      provider.verifyOtp({
        providerReference: challenge.providerReference,
        otp: '000000',
      }),
    ).resolves.toBe(false);
  });

  it('refuses to issue a code in production', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'production';
    process.env.PTERP_SIMULATION_MODE = 'true';

    const provider = new SimulatedOtpProvider();
    await expect(
      provider.sendOtp({
        userId: 'user-id',
        mobile: '+15555550100',
        challengeId: 'challenge-id',
      }),
    ).rejects.toThrow('OTP simulation is only available');
  });

  it('uses the fixed prototype OTP only when demo auth is enabled in staging', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    process.env.PTERP_SIMULATION_MODE = 'true';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';

    const provider = new SimulatedOtpProvider();
    const challenge = await provider.sendOtp({
      userId: 'demo-user',
      mobile: '+15555550100',
      challengeId: 'demo-challenge-id',
    });

    expect(challenge.simulationCode).toBe('123456');
    await expect(
      provider.verifyOtp({
        providerReference: challenge.providerReference,
        otp: '123456',
      }),
    ).resolves.toBe(true);
  });

  it('uses a six-digit OTP only for the Yadav staging demo account', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    process.env.PTERP_SIMULATION_MODE = 'true';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    process.env.PTERP_YADAV_DEMO_OTP = '123456';

    const provider = new SimulatedOtpProvider();
    const yadavChallenge = await provider.sendOtp({
      userId: YADAV_DEMO_ACCOUNT_ID,
      mobile: '+15555550100',
      challengeId: 'yadav-challenge',
    });

    expect(yadavChallenge.simulationCode).toBe('123456');
    await expect(
      provider.verifyOtp({
        providerReference: yadavChallenge.providerReference,
        otp: '123456',
      }),
    ).resolves.toBe(true);
    await expect(
      provider.verifyOtp({
        providerReference: yadavChallenge.providerReference,
        otp: '1234',
      }),
    ).resolves.toBe(false);

    const otherChallenge = await provider.sendOtp({
      userId: 'another-demo-user',
      mobile: '+15555550101',
      challengeId: 'other-challenge',
    });
    expect(otherChallenge.simulationCode).toBe('123456');
  });

  it('uses the fixed Yadav OTP only in explicitly enabled non-production demo mode', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'development';
    process.env.PTERP_SIMULATION_MODE = 'true';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';

    const provider = new SimulatedOtpProvider();
    const challenge = await provider.sendOtp({
      userId: 'registered-random-user-id',
      username: 'yadav@admin.com',
      mobile: '+15555550100',
      challengeId: 'local-yadav-challenge',
    });

    expect(challenge.simulationCode).toBe('123456');
    await expect(
      provider.verifyOtp({
        providerReference: challenge.providerReference,
        otp: '123456',
      }),
    ).resolves.toBe(true);

    process.env.PTERP_DEPLOYMENT_ENV = 'production';
    await expect(
      provider.sendOtp({
        userId: YADAV_DEMO_ACCOUNT_ID,
        mobile: '+15555550100',
        challengeId: 'production-yadav-challenge',
      }),
    ).rejects.toThrow('OTP simulation is only available');
  });

  it('uses fixed 123456 for any demo unit when DEMO_MODE=true in development, never in production', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'development';
    process.env.DEMO_MODE = 'true';

    const provider = new SimulatedOtpProvider();
    const challenge = await provider.sendOtp({
      userId: 'new-unit-user-id',
      username: 'newunit@admin.com',
      mobile: '0000000000',
      challengeId: 'new-unit-challenge',
    });

    expect(challenge.simulationCode).toBe('123456');
    await expect(
      provider.verifyOtp({
        providerReference: challenge.providerReference,
        otp: '123456',
      }),
    ).resolves.toBe(true);

    process.env.PTERP_DEPLOYMENT_ENV = 'production';
    await expect(
      provider.sendOtp({
        userId: 'new-unit-user-id',
        mobile: '0000000000',
        challengeId: 'prod-challenge',
      }),
    ).rejects.toThrow('OTP simulation is only available');
  });
});
