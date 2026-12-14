import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  getDeploymentEnvironment,
  isSimulationEnabled,
  requireSimulationEnabled,
} from '../common/runtime-config.js';
import { YADAV_DEMO_ACCOUNT_ID } from './demo-accounts.js';

export const AUTH_OTP_PROVIDER = Symbol('AUTH_OTP_PROVIDER');

export interface OtpProvider {
  sendOtp(input: {
    userId: string;
    username?: string;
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
    username?: string;
    mobile: string;
    challengeId: string;
  }): Promise<{
    providerReference: string;
    expiresAt: Date;
    simulationCode?: string;
  }> {
    requireSimulationEnabled('OTP');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const yadavDemo = this.isYadavDemoEnabled(input.userId, input.username);
    return {
      providerReference: yadavDemo
        ? `yadav-demo:${input.challengeId}`
        : input.challengeId,
      expiresAt,
      simulationCode: this.codeFor(
        input.challengeId,
        yadavDemo ? YADAV_DEMO_ACCOUNT_ID : undefined,
      ),
    };
  }

  async verifyOtp(input: {
    providerReference: string;
    otp: string;
  }): Promise<boolean> {
    if (!isSimulationEnabled()) return false;
    const isYadavDemo = input.providerReference.startsWith('yadav-demo:');
    const challengeId = isYadavDemo
      ? input.providerReference.slice('yadav-demo:'.length)
      : input.providerReference;
    const expectedCode = this.codeFor(
      challengeId,
      isYadavDemo ? YADAV_DEMO_ACCOUNT_ID : undefined,
    );
    if (
      !/^\d{4,6}$/.test(input.otp) ||
      input.otp.length !== expectedCode.length
    ) {
      return false;
    }
    const expected = Buffer.from(expectedCode);
    const actual = Buffer.from(input.otp);
    return timingSafeEqual(expected, actual);
  }

  private isYadavDemoEnabled(userId: string, username?: string): boolean {
    const environment = getDeploymentEnvironment();
    return (
      (userId === YADAV_DEMO_ACCOUNT_ID ||
        username?.trim().toLowerCase() === 'yadav@admin.com') &&
      process.env.PTERP_DEMO_AUTH_ENABLED === 'true' &&
      environment !== 'production'
    );
  }

  private codeFor(challengeId: string, userId?: string): string {
    const environment = getDeploymentEnvironment();
    if (
      userId === YADAV_DEMO_ACCOUNT_ID &&
      process.env.PTERP_DEMO_AUTH_ENABLED === 'true' &&
      (environment === 'development' || environment === 'test')
    ) {
      return '123456';
    }

    if (
      process.env.PTERP_DEMO_AUTH_ENABLED === 'true' &&
      environment === 'staging'
    ) {
      if (userId === YADAV_DEMO_ACCOUNT_ID) {
        const code = process.env.PTERP_YADAV_DEMO_OTP;
        if (!code || !/^\d{6}$/.test(code)) {
          throw new ServiceUnavailableException(
            'PTERP_YADAV_DEMO_OTP must be a six-digit code for the Yadav staging demo account.',
          );
        }
        return code;
      }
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
