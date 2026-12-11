import { StorageService } from '../common/storage.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { EngineService } from './engine.service.js';

describe('EngineService (SOW 5.4 PT Calculation Engine)', () => {
  let storage: StorageService;
  let engine: EngineService;

  beforeEach(() => {
    storage = new StorageService();
    engine = new EngineService(storage, {
      listEmployees: async (unitIds) =>
        storage.db.employees.filter(
          (employee) => !unitIds || unitIds.includes(employee.unitId),
        ),
      getMonthlyPays: async (unitId, period) =>
        storage.db.monthlyPays.filter(
          (pay) => pay.unitId === unitId && pay.period === period,
        ),
    });
  });

  it('computes the exact SOW worked example (Employees A-E = Rs 600)', async () => {
    const result = await engine.calculateUnitReturn({
      period: '2026-10',
      employees: [
        {
          name: 'Employee A',
          gender: 'MALE',
          payHeads: {
            basic: 10000,
            da: 0,
            hra: 0,
            bonus: 0,
            otherAllowance: 0,
          },
        },
        {
          name: 'Employee B',
          gender: 'FEMALE',
          payHeads: {
            basic: 12000,
            da: 0,
            hra: 0,
            bonus: 0,
            otherAllowance: 0,
          },
        },
        {
          name: 'Employee C',
          gender: 'MALE',
          payHeads: {
            basic: 15000,
            da: 0,
            hra: 0,
            bonus: 0,
            otherAllowance: 0,
          },
        },
        {
          name: 'Employee D',
          gender: 'FEMALE',
          payHeads: {
            basic: 25000,
            da: 0,
            hra: 0,
            bonus: 0,
            otherAllowance: 0,
          },
        },
        {
          name: 'Employee E',
          gender: 'MALE',
          payHeads: {
            basic: 60000,
            da: 0,
            hra: 0,
            bonus: 0,
            otherAllowance: 0,
          },
        },
      ],
    });

    expect(result.employees.map((e) => e.computedPt)).toEqual([
      0, 0, 200, 200, 200,
    ]);
    expect(result.grossPtTax).toBe(600);
    expect(result.netPayable).toBe(600);
    expect(result.ruleVersionId).toBe('RULE-2025-V1');
  });

  it('passes all 8 verification test pack cases on notified rule table', async () => {
    const pack = await engine.runVerificationTestPack('RULE-2025-V1');
    expect(pack.allPassed).toBe(true);
    expect(pack.passedCount).toBe(8);
  });

  it('calculates only for a unit signatory or payroll user’s own unit', async () => {
    const user = storage.db.users.find(
      (candidate) => candidate.id === 'usr-unit-1',
    )!;
    const auth: AuthenticatedContext = {
      user,
      effectiveRole: user.role,
      authorisedUnitIds: [],
      delegatedFromUserIds: [],
    };

    const result = await engine.calculateForAuthorizedUser(auth, {
      period: '2026-10',
    });
    expect(result.employeeCount).toBeGreaterThan(0);
    await expect(
      engine.calculateForAuthorizedUser(auth, {
        unitId: 'UNIT-ANK-118',
        period: '2026-10',
      }),
    ).rejects.toThrow('Units may calculate PT only for their own unit');
  });

  it('requires active return-preparation authorisation for Associate calculations', async () => {
    const user = storage.db.users.find(
      (candidate) => candidate.id === 'usr-assoc-1',
    )!;
    const authorisation = storage.db.associateAuthorisations.find(
      (candidate) => candidate.associateUserId === user.id,
    )!;
    authorisation.validFrom = '2000-01-01';
    authorisation.validTo = '9999-12-31';
    const auth: AuthenticatedContext = {
      user,
      effectiveRole: user.role,
      authorisedUnitIds: ['UNIT-SND-042'],
      authorisedUnitServices: {
        [authorisation.unitId]: authorisation.services,
      },
      delegatedFromUserIds: [],
    };
    expect(
      (
        await engine.calculateForAuthorizedUser(auth, {
          unitId: authorisation.unitId,
          period: '2026-10',
        })
      ).employeeCount,
    ).toBeGreaterThan(0);

    authorisation.services = authorisation.services.filter(
      (service) => service !== 'RETURN_PREPARATION',
    );
    auth.authorisedUnitServices![authorisation.unitId] =
      authorisation.services;
    await expect(
      engine.calculateForAuthorizedUser(auth, {
        unitId: authorisation.unitId,
        period: '2026-10',
      }),
    ).rejects.toThrow(
      'Associate is not authorised to prepare returns for this unit',
    );
  });

  it('limits PT Officer calculations to the officer’s jurisdiction', async () => {
    const user = storage.db.users.find(
      (candidate) => candidate.id === 'usr-pto-1',
    )!;
    const auth: AuthenticatedContext = {
      user,
      effectiveRole: user.role,
      authorisedUnitIds: [],
      delegatedFromUserIds: [],
    };

    expect(
      (
        await engine.calculateForAuthorizedUser(auth, {
          unitId: 'UNIT-SND-042',
          period: '2026-10',
        })
      ).employeeCount,
    ).toBeGreaterThan(0);
    await expect(
      engine.calculateForAuthorizedUser(auth, {
        unitId: 'UNIT-ANK-118',
        period: '2026-10',
      }),
    ).rejects.toThrow(
      'PT Officer may calculate only for an assigned jurisdiction',
    );
  });

  it('rejects invalid periods and unknown rule versions instead of using defaults', async () => {
    expect(() => engine.getDaysInMonth('2026-13')).toThrow(
      'valid year and month',
    );
    await expect(
      engine.selectRuleVersion('2026-10', 'RULE-NOT-FOUND'),
    ).rejects.toThrow('Rule version RULE-NOT-FOUND not found');
  });

  it('restricts verification test packs to rule-table viewers and approved rules', async () => {
    const unitUser = storage.db.users.find(
      (candidate) => candidate.id === 'usr-unit-1',
    )!;
    const unitAuth: AuthenticatedContext = {
      user: unitUser,
      effectiveRole: unitUser.role,
      authorisedUnitIds: [],
      delegatedFromUserIds: [],
    };
    await expect(engine.runAuthorizedVerificationTestPack(unitAuth)).rejects.toThrow(
      'Role is not permitted to access rule verification tests',
    );

    const adminUser = storage.db.users.find(
      (candidate) => candidate.id === 'usr-admin-1',
    )!;
    const adminAuth: AuthenticatedContext = {
      user: adminUser,
      effectiveRole: adminUser.role,
      authorisedUnitIds: [],
      delegatedFromUserIds: [],
    };
    await expect(
      engine.runAuthorizedVerificationTestPack(adminAuth, 'RULE-UNKNOWN'),
    ).rejects.toThrow('Rule version RULE-UNKNOWN not found');
    expect(
      (await engine.runAuthorizedVerificationTestPack(adminAuth)).allPassed,
    ).toBe(true);
  });
});
