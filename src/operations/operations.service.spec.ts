import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { AuditService } from '../common/audit.service.js';
import { StorageService } from '../common/storage.service.js';
import { OperationsService } from './operations.service.js';
import { DocumentMalwareScannerService } from './document-malware-scanner.service.js';
import { VaultFileStorageService } from './vault-file-storage.service.js';

describe('OperationsService document vault', () => {
  let directory: string;
  let previousPath: string | undefined;

  beforeEach(async () => {
    previousPath = process.env.PTERP_DOCUMENT_STORAGE_PATH;
    directory = await mkdtemp(join(tmpdir(), 'pterp-vault-service-test-'));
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

  function createService() {
    const storage = new StorageService();
    const user = storage.db.users.find((item) => item.role === 'UNIT');
    if (!user?.unitId) throw new Error('Unit test persona is not seeded.');
    const auth: AuthenticatedContext = {
      user,
      effectiveRole: 'UNIT',
      authorisedUnitIds: [user.unitId],
      delegatedFromUserIds: [],
    };
    const service = new OperationsService(
      storage,
      new AuditService(storage),
      undefined,
      undefined,
      undefined,
      new VaultFileStorageService(),
      new DocumentMalwareScannerService(),
    );
    return { auth, service, unitId: user.unitId };
  }

  it('stores real PDF bytes and permits the owning unit to download them', async () => {
    const { auth, service, unitId } = createService();
    const content = Buffer.from('%PDF-1.7\nunit document');
    const uploaded = await service.uploadVaultDocument(
      auth,
      { unitId, category: 'RETURN', title: 'Filed return' },
      {
        buffer: content,
        originalname: 'return.pdf',
        mimetype: 'application/pdf',
        size: content.length,
      },
    );

    const download = await service.downloadVaultDocument(auth, uploaded.id);
    const chunks: Buffer[] = [];
    for await (const chunk of download.stream) {
      chunks.push(Buffer.from(chunk));
    }

    expect(download.fileName).toBe('return.pdf');
    expect(Buffer.concat(chunks)).toEqual(content);
  });

  it('rejects a unit upload targeting another unit', async () => {
    const { auth, service } = createService();
    const content = Buffer.from('%PDF-1.7\nunit document');

    await expect(
      service.uploadVaultDocument(
        auth,
        {
          unitId: 'UNIT-ANK-118',
          category: 'RETURN',
          title: 'Other unit return',
        },
        {
          buffer: content,
          originalname: 'return.pdf',
          mimetype: 'application/pdf',
          size: content.length,
        },
      ),
    ).rejects.toThrow('Units may access documents only for their own unit.');
  });

  it('rejects files that are not PDF content', async () => {
    const { auth, service, unitId } = createService();
    const content = Buffer.from('not a PDF');

    await expect(
      service.uploadVaultDocument(
        auth,
        { unitId, category: 'RETURN', title: 'Invalid file' },
        {
          buffer: content,
          originalname: 'return.pdf',
          mimetype: 'application/pdf',
          size: content.length,
        },
      ),
    ).rejects.toThrow('Only valid PDF documents are accepted.');
  });
});
