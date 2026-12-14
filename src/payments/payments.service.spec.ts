import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import type { AuditService } from '../common/audit.service.js';
import type { StorageService } from '../common/storage.service.js';
import type { UnitMaster } from '../common/types.js';
import { PaymentsService } from './payments.service.js';

const originalDeploymentEnvironment = process.env.PTERP_DEPLOYMENT_ENV;

afterEach(() => {
  if (originalDeploymentEnvironment === undefined) {
    delete process.env.PTERP_DEPLOYMENT_ENV;
  } else {
    process.env.PTERP_DEPLOYMENT_ENV = originalDeploymentEnvironment;
  }
});

function createHarness() {
  const unit = {
    id: 'unit-1',
    name: 'Yadav Construction',
    status: 'ACTIVE',
  } as UnitMaster;
  const db = {
    units: [unit],
    ptStatements: [],
    challans: [],
    paymentExceptions: [],
    demands: [],
    certificates: [],
    defaulters: [],
    returns: [],
  };
  const storage = {
    db,
    save: vi.fn(),
  } as unknown as StorageService;
  const audit = { log: vi.fn().mockResolvedValue(undefined) };
  const service = new PaymentsService(
    storage,
    audit as unknown as AuditService,
  );
  const auth = {
    effectiveRole: 'UNIT',
    user: {
      id: 'user-1',
      username: 'unit@example.test',
      fullName: 'Unit Operator',
      role: 'UNIT',
      unitId: unit.id,
    },
    authorisedUnitIds: [unit.id],
    delegatedFromUserIds: [],
  } as unknown as AuthenticatedContext;
  return { db, service, auth, audit };
}

const csv = [
  'Sr. No.,Name,Designation,Payable days,Wages,PT',
  '1,Example Employee,OPERATOR,20,21538,200',
  '2,Second Employee,HELPER,10,8846,0',
].join('\n');

describe('PaymentsService PT statement workflow', () => {
  it('requires an active registered unit name match before importing', async () => {
    const { db, service, auth } = createHarness();

    await expect(
      service.importPtStatement(
        auth,
        {
          unitId: 'unit-1',
          unitName: 'Different Company',
          period: '2026-09',
        },
        { originalname: 'pt.csv', buffer: Buffer.from(csv) },
      ),
    ).rejects.toThrow('does not match selected registered unit');
    expect(db.ptStatements).toHaveLength(0);
  });

  it('calculates the uploaded PT total, creates one linked challan, and records the simulated receipt', async () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    const { db, service, auth } = createHarness();
    const statement = await service.importPtStatement(
      auth,
      {
        unitId: 'unit-1',
        unitName: 'YADAV CONSTRUCTION',
        period: '2026-09',
        projectName: 'RIL Z2 PROJECT, KUTCHH',
      },
      { originalname: 'employees.csv', buffer: Buffer.from(csv) },
    );

    expect(statement).toMatchObject({
      employeeCount: 2,
      totalWages: 30384,
      totalPt: 200,
      status: 'READY',
      employeePreview: [
        { name: 'Example Employee', professionalTax: 200 },
        { name: 'Second Employee', professionalTax: 0 },
      ],
    });

    const challan = await service.createChallanFromPtStatement(
      auth,
      statement.id,
    );
    expect(challan).toMatchObject({
      unitId: 'unit-1',
      period: '2026-09',
      taxAmount: 200,
      totalAmount: 200,
      ptStatementId: statement.id,
      employeeCount: 2,
      totalWages: 30384,
    });
    expect(
      await service.createChallanFromPtStatement(auth, statement.id),
    ).toEqual(challan);

    await service.payChallan(auth, challan.id, {
      paymentMode: 'GRAS_TREASURY',
    });

    expect(db.ptStatements[0]).toMatchObject({
      status: 'PAID',
      challanId: challan.id,
    });
    expect(db.certificates[0]).toMatchObject({
      type: 'RECEIPT',
      simulationStatus: 'SIMULATED',
      payloadSummary: expect.stringContaining(
        'Period 2026-09 | Employees 2 | Wages ₹30384 | PT ₹200 | Total ₹200 | Project RIL Z2 PROJECT, KUTCHH',
      ),
    });
  });
});
