import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { StorageService } from '../common/storage.service.js';
import { AuthService } from '../auth/auth.service.js';
import { PaymentsService } from './payments.service.js';
import { PtReceiptPdfService } from './pt-receipt-pdf.service.js';

const originalNodeEnv = process.env.NODE_ENV;
const originalDeploymentEnvironment = process.env.PTERP_DEPLOYMENT_ENV;
const originalDemoAuthEnabled = process.env.PTERP_DEMO_AUTH_ENABLED;
const originalSimulationMode = process.env.PTERP_SIMULATION_MODE;
const originalDemoMode = process.env.DEMO_MODE;

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalDeploymentEnvironment === undefined) {
    delete process.env.PTERP_DEPLOYMENT_ENV;
  } else {
    process.env.PTERP_DEPLOYMENT_ENV = originalDeploymentEnvironment;
  }
  if (originalDemoAuthEnabled === undefined) {
    delete process.env.PTERP_DEMO_AUTH_ENABLED;
  } else {
    process.env.PTERP_DEMO_AUTH_ENABLED = originalDemoAuthEnabled;
  }
  if (originalSimulationMode === undefined) {
    delete process.env.PTERP_SIMULATION_MODE;
  } else {
    process.env.PTERP_SIMULATION_MODE = originalSimulationMode;
  }
  if (originalDemoMode === undefined) {
    delete process.env.DEMO_MODE;
  } else {
    process.env.DEMO_MODE = originalDemoMode;
  }
});

describe('Yadav PT demo flow', () => {
  it('registers, authenticates, imports, pays, and generates a receipt', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PTERP_DEPLOYMENT_ENV = 'test';
    process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
    process.env.PTERP_SIMULATION_MODE = 'true';

    const storage = new StorageService();
    const audit = new AuditService(storage);
    const authService = new AuthService(storage, audit);
    const registration = await authService.registerDemoUnit({
      name: 'Yadav Construction',
      code: 'YADAV-CONSTRUCTION',
      email: 'yadav@admin.com',
      password: 'Yadav1234',
    });
    const login = await authService.initiateLogin(
      'yadav@admin.com',
      'Yadav1234',
    );
    const session = await authService.verifyOtpAndCreateSession(
      login.challengeId,
      '123456',
    );
    const auth = {
      user: session.user,
      effectiveRole: session.user.role,
      authorisedUnitIds: session.authorisedUnitIds,
      delegatedFromUserIds: [],
    } as AuthenticatedContext;
    const paymentsService = new PaymentsService(storage, audit);
    const csv = [
      '\uFEFFEmployee Name,Professional Tax Amount',
      'Asha Patel,200',
      'Ravi Shah,150',
    ].join('\n');
    const upload = {
      unitId: registration.unit.id,
      unitName: 'Yadav Construction',
      period: '2026-09',
    };
    const file = {
      originalname: 'yadav.csv',
      buffer: Buffer.from(csv),
    };

    const preview = await paymentsService.previewPtStatement(auth, upload, file);
    expect(preview).toMatchObject({
      employeeCount: 2,
      totalPt: 350,
      errors: [],
    });

    const statement = await paymentsService.importPtStatement(
      auth,
      upload,
      file,
    );
    const order = await paymentsService.createPtPaymentOrder(
      auth,
      statement.id,
      {
        paymentMode: 'UPI',
        idempotencyKey: 'yadav-pt-demo-flow-001',
      },
    );
    const paid = await paymentsService.confirmPtPayment(
      auth,
      statement.id,
      order.payment.id,
      'SUCCESS',
    );
    const payments = await paymentsService.listPtStatementPayments(
      auth,
      statement.id,
    );
    const receipt = await paymentsService.getPtPaymentReceipt(
      auth,
      statement.id,
      order.payment.id,
    );
    const pdf = await new PtReceiptPdfService().render(receipt);

    expect(session.user).toMatchObject({
      email: 'yadav@admin.com',
      unitId: registration.unit.id,
    });
    expect(paid.payment).toMatchObject({
      status: 'SUCCESS',
      amount: 350,
      receiptNumber: expect.stringMatching(/^RCPT-/),
    });
    expect(payments).toHaveLength(1);
    expect(payments[0].receiptNumber).toBe(paid.payment.receiptNumber);
    expect(receipt.employees.map((employee) => employee.employeeName)).toEqual([
      'Asha Patel',
      'Ravi Shah',
    ]);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('supports full DEMO_MODE=true flow with the 40-row Yadav Construction CSV', async () => {
    process.env.NODE_ENV = 'development';
    process.env.PTERP_DEPLOYMENT_ENV = 'development';
    process.env.DEMO_MODE = 'true';

    const storage = new StorageService();
    const audit = new AuditService(storage);
    const authService = new AuthService(storage, audit);
    const registration = await authService.registerDemoUnit({
      name: 'Yadav Construction',
      code: 'YADAV-CONSTRUCTION',
      email: 'yadav@admin.com',
      password: 'Yadav1234',
    });
    const login = await authService.initiateLogin(
      'yadav@admin.com',
      'Yadav1234',
    );
    const session = await authService.verifyOtpAndCreateSession(
      login.challengeId,
      '123456',
    );
    const auth = {
      user: session.user,
      effectiveRole: session.user.role,
      authorisedUnitIds: session.authorisedUnitIds,
      delegatedFromUserIds: [],
    } as AuthenticatedContext;
    const paymentsService = new PaymentsService(storage, audit);
    const csvBuffer = readFileSync(
      resolve(process.cwd(), '..', 'docs', 'samples', 'yadav.csv'),
    );
    const upload = {
      unitId: registration.unit.id,
      unitName: 'Yadav Construction',
      period: '2026-09',
      projectName: 'RIL Z2 PROJECT , KUTCHH',
    };
    const file = { originalname: 'yadav.csv', buffer: csvBuffer };

    const statement = await paymentsService.importPtStatement(auth, upload, file);
    expect(statement.employeeCount).toBe(40);
    expect(statement.totalPt).toBe(4400);

    // Re-importing identical file is idempotent and does not duplicate lines
    const reimport = await paymentsService.importPtStatement(auth, upload, file);
    expect(reimport.id).toBe(statement.id);
    const lines = await paymentsService.listPtStatementLines(auth, statement.id);
    expect(lines).toHaveLength(40);

    const order = await paymentsService.createPtPaymentOrder(auth, statement.id, {
      paymentMode: 'NET_BANKING',
      idempotencyKey: 'yadav-full-csv-pay-all-001',
    });
    const paid = await paymentsService.confirmPtPayment(
      auth,
      statement.id,
      order.payment.id,
      'SUCCESS',
    );
    expect(paid.payment).toMatchObject({
      status: 'SUCCESS',
      amount: 4400,
      employeeCount: 40,
    });
    expect(paid.employees.filter((line) => line.ptAmount > 0)).toHaveLength(22);
    const pdf = await new PtReceiptPdfService().render(paid);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});
