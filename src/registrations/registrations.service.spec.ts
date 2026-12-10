import { AuditService } from '../common/audit.service.js';
import { StorageService } from '../common/storage.service.js';
import { RegistrationsService } from './registrations.service.js';

describe('RegistrationsService public certificate verification', () => {
  it('does not expose PAN values in the public verification response', async () => {
    const storage = new StorageService();
    const certificate = storage.db.certificates[0];
    const service = new RegistrationsService(
      storage,
      new AuditService(storage),
      {
        findPublicCertificate: async () => certificate,
      } as never,
    );

    const result = await service.verifyPublicCertificate(certificate.qrToken);

    expect(result.verified).toBe(true);
    expect(result.certificate.payloadSummary).not.toContain('AABCA4821K');
  });
});
