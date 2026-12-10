import { resolveSessionSecret } from './auth.guard.js';

describe('session secret configuration', () => {
  it('requires a strong configured secret in production', () => {
    expect(() => resolveSessionSecret('production', undefined)).toThrow(
      'PTERP_SESSION_SECRET must be configured with at least 32 bytes in production.',
    );
    expect(() => resolveSessionSecret('production', 'too-short')).toThrow(
      'PTERP_SESSION_SECRET must be configured with at least 32 bytes in production.',
    );
    expect(resolveSessionSecret('production', 'a'.repeat(32))).toBe('a'.repeat(32));
  });

  it('preserves the existing local/demo session secret behavior', () => {
    expect(resolveSessionSecret('development', undefined)).toBe(
      'gidc-pt-system-2026-hmac-secret',
    );
  });
});
