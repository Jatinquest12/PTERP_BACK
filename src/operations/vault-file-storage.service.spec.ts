import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultFileStorageService } from './vault-file-storage.service.js';

describe('VaultFileStorageService', () => {
  let directory: string;
  let previousPath: string | undefined;

  beforeEach(async () => {
    previousPath = process.env.PTERP_DOCUMENT_STORAGE_PATH;
    directory = await mkdtemp(join(tmpdir(), 'pterp-vault-test-'));
    process.env.PTERP_DOCUMENT_STORAGE_PATH = directory;
  });

  afterEach(async () => {
    if (previousPath === undefined) {
      delete process.env.PTERP_DOCUMENT_STORAGE_PATH;
    } else {
      process.env.PTERP_DOCUMENT_STORAGE_PATH = previousPath;
    }
    await rm(directory, { recursive: true, force: true });
  });

  it('stores and reads document bytes from the configured directory', async () => {
    const id = `DOC-${randomUUID()}`;
    const content = Buffer.from('%PDF-1.7\nvault test');
    const storage = new VaultFileStorageService();

    await storage.save(id, content);
    const file = await storage.open(id);
    const chunks: Buffer[] = [];
    for await (const chunk of file.stream) {
      chunks.push(Buffer.from(chunk));
    }

    expect(file.size).toBe(content.length);
    expect(Buffer.concat(chunks)).toEqual(content);
  });

  it('rejects document identifiers that are not generated vault IDs', async () => {
    const storage = new VaultFileStorageService();
    await expect(storage.open('../outside.pdf')).rejects.toThrow(
      'Vault document not found.',
    );
  });
});
