import { AuditService } from './audit.service.js';
import { assertMakerChecker, canPerformAction, maskPan } from './rbac.js';
import { StorageService } from './storage.service.js';
import { RulesService } from '../rules/rules.service.js';
import { EngineService } from '../engine/engine.service.js';

describe('RBAC, PAN Masking, Maker-Checker & Audit Chain', () => {
  it('enforces Section 6 RBAC matrix and separation of duties', () => {
    expect(canPerformAction('SYSTEM_ADMIN', 'RULE_TABLES_MASTERS', ['M'])).toBe(true);
    expect(canPerformAction('SYSTEM_ADMIN', 'RETURN_FILING', ['S', 'P', 'A'])).toBe(false);
    expect(canPerformAction('LEADERSHIP_AUDITOR', 'RETURN_FILING', ['V'])).toBe(true);
    expect(canPerformAction('LEADERSHIP_AUDITOR', 'RETURN_FILING', ['A'])).toBe(false);
    expect(canPerformAction('HELPDESK', 'PAYMENT_CHALLAN', ['S', 'P', 'A'])).toBe(false);
  });

  it('masks PAN for roles that do not need it (EM-08)', () => {
    expect(maskPan('AABCA4821K', 'UNIT')).toBe('AABCA4821K');
    expect(maskPan('AABCA4821K', 'PT_OFFICER')).toBe('AABCA4821K');
    expect(maskPan('AABCA4821K', 'ACCOUNTS_OFFICER')).toBe('AABC****1K');
    expect(maskPan('AABCA4821K', 'HELPDESK')).toBe('AABC****1K');
  });

  it('blocks maker-checker self-approval on rule table changes', async () => {
    const storage = new StorageService();
    const audit = new AuditService(storage);
    const engine = new EngineService(storage);
    const rules = new RulesService(storage, audit, engine);

    const maker = storage.db.users.find((u) => u.id === 'usr-admin-1')!;
    const checker = storage.db.users.find((u) => u.id === 'usr-admin-2')!;

    expect(() => assertMakerChecker(maker.id, maker.id, 'RuleVersion')).toThrow();
    await expect(
      rules.decideRuleVersion('RULE-2026-DRAFT', 'APPROVE', maker),
    ).rejects.toThrow();

    const approved = await rules.decideRuleVersion(
      'RULE-2026-DRAFT',
      'APPROVE',
      checker,
    );
    expect(approved.status).toBe('ACTIVE');
    expect(approved.approvedBy).toBe(checker.id);
  });

  it('detects tampering in the SHA-256 audit log chain', async () => {
    const storage = new StorageService();
    const audit = new AuditService(storage);

    expect((await audit.verifyChain()).valid).toBe(true);

    await audit.log({
      actorId: 'usr-unit-1',
      actorName: 'Aarav Shah',
      actorRole: 'UNIT',
      action: 'TEST_ACTION',
      entityType: 'Test',
      entityId: 'T-1',
      summary: 'Chain check',
    });
    expect((await audit.verifyChain()).valid).toBe(true);

    // Tamper with an entry summary
    storage.db.auditLogs[0].summary = 'Tampered summary';
    const check = await audit.verifyChain();
    expect(check.valid).toBe(false);
    expect(check.brokenAtSeq).toBe(1);
  });
});
