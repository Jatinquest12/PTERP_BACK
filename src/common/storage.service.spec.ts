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
  it('refuses to use JSON storage in production', () => {
    process.env.NODE_ENV = 'production';

    expect(() => new StorageService()).toThrow(
      'The application still uses JSON storage for business data and cannot run in production.',
    );
  });
});
