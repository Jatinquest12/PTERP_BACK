import { StorageService } from '../common/storage.service.js';
import { EngineService } from './engine.service.js';

describe('EngineService (SOW 5.4 PT Calculation Engine)', () => {
  let storage: StorageService;
  let engine: EngineService;

  beforeEach(() => {
    storage = new StorageService();
    engine = new EngineService(storage);
  });

  it('computes the exact SOW worked example (Employees A-E = Rs 600)', () => {
    const result = engine.calculateUnitReturn({
      period: '2026-10',
      employees: [
        { name: 'Employee A', gender: 'MALE', payHeads: { basic: 10000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee B', gender: 'FEMALE', payHeads: { basic: 12000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee C', gender: 'MALE', payHeads: { basic: 15000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee D', gender: 'FEMALE', payHeads: { basic: 25000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee E', gender: 'MALE', payHeads: { basic: 60000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
      ],
    });

    expect(result.employees.map((e) => e.computedPt)).toEqual([0, 0, 200, 200, 200]);
    expect(result.grossPtTax).toBe(600);
    expect(result.netPayable).toBe(600);
    expect(result.ruleVersionId).toBe('RULE-2025-V1');
  });

  it('passes all 8 verification test pack cases on notified rule table', () => {
    const pack = engine.runVerificationTestPack('RULE-2025-V1');
    expect(pack.allPassed).toBe(true);
    expect(pack.passedCount).toBe(8);
  });
});
