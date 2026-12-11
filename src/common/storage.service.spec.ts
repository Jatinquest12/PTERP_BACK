import { afterEach, describe, expect, it } from 'vitest';
import { StorageService } from './storage.service.js';

const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
});

describe('StorageService', () => {
  it('keeps production data in PostgreSQL instead of JSON storage', () => {
    process.env.NODE_ENV = 'production';

    const storage = new StorageService();

    expect(storage.db.users).toEqual([]);
    expect(() => storage.save()).toThrow(
      'Production business data must be persisted through PostgreSQL.',
    );
    expect(() => storage.resetToSeed()).toThrow(
      'Seed data cannot be written in production.',
    );
  });
});
