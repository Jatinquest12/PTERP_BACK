import { Injectable, NotFoundException } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { access, mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';

const DOCUMENT_ID_PATTERN = /^DOC-[a-f0-9-]{36}$/i;

@Injectable()
export class VaultFileStorageService {
  private readonly rootDirectory: string;

  constructor() {
    const configuredPath = process.env.PTERP_DOCUMENT_STORAGE_PATH?.trim();
    if (process.env.NODE_ENV === 'production' && !configuredPath) {
      throw new Error(
        'PTERP_DOCUMENT_STORAGE_PATH must point to a durable document volume in production.',
      );
    }
    this.rootDirectory = resolve(
      configuredPath || join(process.cwd(), 'data', 'documents'),
    );
  }

  private pathFor(documentId: string): string {
    if (!DOCUMENT_ID_PATTERN.test(documentId)) {
      throw new NotFoundException('Vault document not found.');
    }
    return join(this.rootDirectory, `${documentId}.pdf`);
  }

  async save(documentId: string, content: Buffer): Promise<void> {
    const filePath = this.pathFor(documentId);
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    await writeFile(filePath, content, { flag: 'wx', mode: 0o600 });
  }

  async remove(documentId: string): Promise<void> {
    const filePath = this.pathFor(documentId);
    try {
      await unlink(filePath);
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return;
      }
      throw error;
    }
  }

  async open(
    documentId: string,
  ): Promise<{ stream: Readable; size: number }> {
    const filePath = this.pathFor(documentId);
    try {
      await access(filePath);
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) {
        throw new NotFoundException('Vault document not found.');
      }
      return { stream: createReadStream(filePath), size: fileStat.size };
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        throw new NotFoundException('Vault document file not found.');
      }
      throw error;
    }
  }
}
