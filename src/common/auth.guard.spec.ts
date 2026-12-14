import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveSessionSecret,
  SessionAuthGuard,
  type RequestWithAuth,
} from './auth.guard.js';
import type {
  AuthPersistenceService,
  PersistedAuthContext,
} from '../auth/auth-persistence.service.js';
import { StorageService } from './storage.service.js';
import type { UserAccount } from './types.js';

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

describe('production session context', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousSessionSecret = process.env.PTERP_SESSION_SECRET;

  afterEach(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousSessionSecret === undefined) {
      delete process.env.PTERP_SESSION_SECRET;
    } else {
      process.env.PTERP_SESSION_SECRET = previousSessionSecret;
    }
  });

  it('passes associate service scopes and delegated jurisdictions to handlers', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PTERP_SESSION_SECRET = 'x'.repeat(32);
    const user: UserAccount = {
      id: 'user-id',
      username: 'associate',
      password: '',
      fullName: 'Test Associate',
      role: 'ASSOCIATE',
      email: 'associate@example.test',
      mobile: '0000000000',
      designation: 'Associate',
      active: true,
      locked: false,
      failedAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    const persisted: PersistedAuthContext = {
      user,
      roleGrantId: 'grant-id',
      scopeType: 'GLOBAL',
      scopeId: null,
      authorisedUnitIds: ['unit-id'],
      authorisedUnitServices: { 'unit-id': ['RETURN_PREPARATION'] },
      delegatedFromUserIds: ['officer-id'],
      delegatedJurisdictionIds: ['jurisdiction-id'],
    };
    const persistence = {
      resolveSession: vi.fn().mockResolvedValue(persisted),
    };
    const guard = new SessionAuthGuard(
      undefined,
      new Reflector(),
      persistence as unknown as AuthPersistenceService,
    );
    const request = {
      headers: { 'x-session-token': 'persisted-token' },
    } as RequestWithAuth;
    const handler = () => undefined;
    class TestController {}
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => handler,
      getClass: () => TestController,
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.auth?.authorisedUnitServices).toEqual(
      persisted.authorisedUnitServices,
    );
    expect(request.auth?.delegatedJurisdictionIds).toEqual(
      persisted.delegatedJurisdictionIds,
    );
  });

  it('resolves PostgreSQL-backed sessions in local mode', async () => {
    process.env.NODE_ENV = 'test';
    const user: UserAccount = {
      id: 'yadav-user-id',
      username: 'yadav@admin.com',
      password: '',
      fullName: 'Yadav Construction Administrator',
      role: 'UNIT',
      unitId: 'yadav-unit-id',
      email: 'yadav@admin.com',
      mobile: '+15555550100',
      designation: 'Demo Unit Administrator',
      active: true,
      locked: false,
      failedAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    const persisted: PersistedAuthContext = {
      user,
      roleGrantId: 'unit-role-grant',
      scopeType: 'UNIT',
      scopeId: user.unitId ?? null,
      authorisedUnitIds: [user.unitId ?? ''],
      authorisedUnitServices: {},
      delegatedFromUserIds: [],
      delegatedJurisdictionIds: [],
    };
    const persistence = {
      resolveSession: vi.fn().mockResolvedValue(persisted),
    };
    const guard = new SessionAuthGuard(
      new StorageService(),
      new Reflector(),
      persistence as unknown as AuthPersistenceService,
    );
    const request = {
      headers: { authorization: 'Bearer persisted-session-token' },
    } as RequestWithAuth;
    const handler = () => undefined;
    class TestController {}
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => handler,
      getClass: () => TestController,
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(persistence.resolveSession).toHaveBeenCalledWith(
      'persisted-session-token',
    );
    expect(request.auth?.authorisedUnitIds).toEqual(['yadav-unit-id']);
  });
});
