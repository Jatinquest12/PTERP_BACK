import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isSimulationEnabled, requireSimulationEnabled } from '../common/runtime-config.js';

export const AUTH_OTP_PROVIDER = Symbol('AUTH_OTP_PROVIDER');

export interface OtpProvider {
  sendOtp(input: {
    userId: string;
    mobile: string;
    challengeId: string;
  }): Promise<{
    providerReference: string;
    expiresAt: Date;
    simulationCode?: string;
  }>;
  verifyOtp(input: {
    providerReference: string;
    otp: string;
  }): Promise<boolean>;
}

export class UnconfiguredOtpProvider implements OtpProvider {
  async sendOtp(): Promise<never> {
    throw new ServiceUnavailableException(
      'Production OTP provider is not configured.',
    );
  }

  async verifyOtp(): Promise<never> {
    throw new ServiceUnavailableException(
      'Production OTP provider is not configured.',
    );
  }
}

export class SimulatedOtpProvider implements OtpProvider {
  async sendOtp(input: {
    userId: string;
    mobile: string;
    challengeId: string;
  }): Promise<{
    providerReference: string;
    expiresAt: Date;
    simulationCode?: string;
  }> {
    requireSimulationEnabled('OTP');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    return {
      providerReference: input.challengeId,
      expiresAt,
      simulationCode: this.codeFor(input.challengeId),
    };
  }

  async verifyOtp(input: {
    providerReference: string;
    otp: string;
  }): Promise<boolean> {
    if (!isSimulationEnabled()) return false;
    if (!/^\d{6}$/.test(input.otp)) return false;
    const expected = Buffer.from(this.codeFor(input.providerReference));
    const actual = Buffer.from(input.otp);
    return timingSafeEqual(expected, actual);
  }

  private codeFor(challengeId: string): string {
    if (
      process.env.PTERP_DEMO_AUTH_ENABLED === 'true' &&
      process.env.PTERP_DEPLOYMENT_ENV === 'staging'
    ) {
      return '123456';
    }

    const key =
      process.env.PTERP_SIMULATION_SECRET ??
      process.env.PTERP_SESSION_SECRET ??
      'test-only-pterp-simulation-key';
    const digest = createHmac('sha256', key)
      .update(challengeId)
      .digest()
      .readUInt32BE(0);
    return String(digest % 1_000_000).padStart(6, '0');
  }
}
