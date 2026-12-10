import { ServiceUnavailableException } from '@nestjs/common';

export const AUTH_OTP_PROVIDER = Symbol('AUTH_OTP_PROVIDER');

export interface OtpProvider {
  sendOtp(input: {
    userId: string;
    mobile: string;
    challengeId: string;
  }): Promise<{ providerReference: string; expiresAt: Date }>;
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
