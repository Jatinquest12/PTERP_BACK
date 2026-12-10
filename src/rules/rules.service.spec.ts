import { AuditService } from '../common/audit.service.js';
import { StorageService } from '../common/storage.service.js';
import { EngineService } from '../engine/engine.service.js';
import { RulesService } from './rules.service.js';

describe('RulesService proposal workflow', () => {
  it('rejects invalid effective dates and overlapping tax slabs', async () => {
    const storage = new StorageService();
    const service = new RulesService(
      storage,
      new AuditService(storage),
      new EngineService(storage),
    );
    const actor = storage.db.users.find((user) => user.id === 'usr-admin-1')!;
    const active = storage.db.ruleVersions.find((rule) => rule.status === 'ACTIVE')!;
    const proposal = {
      version: 'v-test',
      effectiveFrom: '2027-01-01',
      annualCap: active.annualCap,
      partMonthMinDays: active.partMonthMinDays,
      roundingMode: active.roundingMode,
      slabs: active.slabs,
      changeNote: 'Test proposal validation',
    };

    await expect(
      service.proposeRuleVersion(
        { ...proposal, effectiveFrom: '2027-02-31' },
        actor,
      ),
    ).rejects.toThrow('valid YYYY-MM-DD date');
    await expect(
      service.proposeRuleVersion(
        {
          ...proposal,
          slabs: [
            ...active.slabs,
            {
              ...active.slabs[0],
              id: 'overlapping-slab',
              lowerLimit: active.slabs[0].lowerLimit + 1,
            },
          ],
        },
        actor,
      ),
    ).rejects.toThrow('overlap');
    expect(storage.db.ruleVersions.some((rule) => rule.version === 'v-test')).toBe(
      false,
    );
  });

  it('requires an approval change note and stores a valid proposal as pending', async () => {
    const storage = new StorageService();
    const service = new RulesService(
      storage,
      new AuditService(storage),
      new EngineService(storage),
    );
    const actor = storage.db.users.find((user) => user.id === 'usr-admin-1')!;
    const active = storage.db.ruleVersions.find((rule) => rule.status === 'ACTIVE')!;
    const proposal = await service.proposeRuleVersion(
      {
        version: `v-test-${Date.now()}`,
        effectiveFrom: '2027-01-01',
        annualCap: active.annualCap,
        partMonthMinDays: active.partMonthMinDays,
        roundingMode: active.roundingMode,
        slabs: active.slabs,
        changeNote: 'Verified business rule change',
      },
      actor,
    );

    expect(proposal.status).toBe('PENDING_APPROVAL');
    expect(proposal.preparedBy).toBe(actor.id);
  });
});
