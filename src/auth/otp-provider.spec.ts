import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedOtpProvider } from './otp-provider.js';

const originalDeploymentEnvironment = process.env.PTERP_DEPLOYMENT_ENV;
const originalNodeEnvironment = process.env.NODE_ENV;
const originalSimulationMode = process.env.PTERP_SIMULATION_MODE;
const originalSimulationSecret = process.env.PTERP_SIMULATION_SECRET;
const originalDemoAuthEnabled = process.env.PTERP_DEMO_AUTH_ENABLED;

afterEach(() => {
  if (originalDeploymentEnvironment === undefined) delete process.env.PTERP_DEPLOYMENT_ENV;
  else process.env.PTERP_DEPLOYMENT_ENV = originalDeploymentEnvironment;
  if (originalNodeEnvironment === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnvironment;
  if (originalSimulationMode === undefined) delete process.env.PTERP_SIMULATION_MODE;
  else process.env.PTERP_SIMULATION_MODE = originalSimulationMode;
  if (originalSimulationSecret === undefined) delete process.env.PTERP_SIMULATION_SECRET;
  else process.env.PTERP_SIMULATION_SECRET = originalSimulationSecret;
  if (originalDemoAuthEnabled === undefined) delete process.env.PTERP_DEMO_AUTH_ENABLED;
  else process.env.PTERP_DEMO_AUTH_ENABLED = originalDemoAuthEnabled;
});

describe('SimulatedOtpProvider', () => {
  it('delivers a verifiable six-digit code only in explicitly enabled staging', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    process.env.PTERP_SIMULATION_MODE = 'true';
    process.env.PTERP_SIMULATION_SECRET = 'test-secret-with-more-than-32-characters';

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
});
