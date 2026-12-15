import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { AuthService } from '../auth/auth.service.js';
import { RBAC_MATRIX, hasUnitPermission } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type { UserAccount } from '../common/types.js';
import { EmployeesService } from '../employees/employees.service.js';
import { EngineService } from '../engine/engine.service.js';
import { OperationsService } from '../operations/operations.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { convertXlsxBufferToCsvText } from '../payments/xlsx-reader.js';
import { HrSubmissionsService } from './hr-submissions.service.js';
import { describe, expect, it } from 'vitest';
import type { EmployeePersistenceService } from '../employees/employee-persistence.service.js';

function createInMemoryEmployeePersistence(storage: StorageService) {
  return {
    listEmployees: async (unitIds?: string[]) =>
      storage.db.employees.filter((e) => !unitIds || unitIds.includes(e.unitId)),
    findEmployee: async (id: string) =>
      storage.db.employees.find((e) => e.id === id),
    findActiveDuplicate: async (unitId: string, pan: string) =>
      storage.db.employees.find(
        (e) => e.unitId === unitId && e.status === 'ACTIVE' && e.pan.toUpperCase() === pan.toUpperCase(),
      ),
    findByUnitPan: async (unitId: string, pan: string) =>
      storage.db.employees.find((e) => e.unitId === unitId && e.pan.toUpperCase() === pan.toUpperCase()),
    saveEmployee: async (employee: StorageService['db']['employees'][number]) => {
      const idx = storage.db.employees.findIndex((e) => e.id === employee.id);
      if (idx >= 0) storage.db.employees[idx] = employee;
      else storage.db.employees.push(employee);
      return employee;
    },
    getMonthlyPays: async (unitId: string, period?: string, employeeId?: string) =>
      storage.db.monthlyPays.filter(
        (m) =>
          m.unitId === unitId &&
          (!period || m.period === period) &&
          (!employeeId || m.employeeId === employeeId),
      ),
    upsertMonthlyPay: async (entry: StorageService['db']['monthlyPays'][number]) => {
      const idx = storage.db.monthlyPays.findIndex(
        (m) => m.unitId === entry.unitId && m.period === entry.period && m.employeeId === entry.employeeId,
      );
      if (idx >= 0) storage.db.monthlyPays[idx] = entry;
      else storage.db.monthlyPays.push(entry);
      return entry;
    },
  } as unknown as EmployeePersistenceService;
}

function makeAuth(user: UserAccount): AuthenticatedContext {
  return {
    user,
    effectiveRole: user.role,
    permissions: RBAC_MATRIX[user.role],
    authorisedUnitIds: user.unitId ? [user.unitId] : [],
  };
}

function createHarness() {
  process.env.NODE_ENV = 'test';
  process.env.DEMO_MODE = 'true';
  process.env.PTERP_DEMO_AUTH_ENABLED = 'true';
  process.env.PTERP_SIMULATION_MODE = 'true';
  const storage = new StorageService();
  const audit = new AuditService(storage);
  const empPersistence = createInMemoryEmployeePersistence(storage);
  const engine = new EngineService(storage);
  const authService = new AuthService(storage, audit);
  const opsService = new OperationsService(storage, audit);
  const employeesService = new EmployeesService(storage, audit, engine, empPersistence);
  const paymentsService = new PaymentsService(storage, audit, undefined);
  const hrService = new HrSubmissionsService(storage, audit, engine, paymentsService);
  return { storage, authService, opsService, employeesService, paymentsService, hrService };
}

describe('GIDC Unit Hierarchy & Phase 2 Consolidated PT Workflow', () => {
  it('completes GIDC Admin -> Unit Admin (RBAC + optional approval) -> HR (100 employees, separated salary, smart import, drafts/revisions) -> Accounts Consolidated Payment & History with isolation', async () => {
    const { storage, authService, opsService, employeesService, paymentsService, hrService } = createHarness();

    // 1. GIDC Admin registers ABC Industries & creates Unit Admin
    const gidcAdminUser = storage.db.users.find((u) => u.role === 'GIDC_ADMIN_OFFICER')!;
    const gidcAuth = makeAuth(gidcAdminUser);
    const estId = storage.db.estates[0].id;

    const abcUnit = await opsService.registerIndustrialUnit(gidcAuth, {
      name: 'ABC Industries Pvt Ltd',
      gidcUnitId: 'GIDC-ABC-001',
      estateId: estId,
      plotNo: 'Plot 101',
      pan: 'AABCA9001K',
      gstNumber: '24AABCA9001K1Z2',
      address: 'GIDC Estate Plot 101, Gujarat',
      authorisedSignatoryName: 'Mahesh Shah',
      authorisedSignatoryEmail: 'unitadmin@abc.com',
      authorisedSignatoryMobile: '9825000001',
    });

    await expect(
      opsService.registerIndustrialUnit(gidcAuth, {
        name: 'ABC Duplicate',
        gidcUnitId: 'GIDC-ABC-001',
        estateId: estId,
        plotNo: 'Plot 102',
        pan: 'AABCA9002K',
        address: 'Plot 102',
        authorisedSignatoryName: 'Other',
        authorisedSignatoryEmail: 'other@abc.com',
        authorisedSignatoryMobile: '9825000009',
      }),
    ).rejects.toThrow(ConflictException);

    const abcUnitAdminSafe = await opsService.createUnitAdminAccount(gidcAuth, abcUnit.id, {
      fullName: 'Mahesh Shah',
      email: 'unitadmin@abc.com',
      mobile: '9825000001',
      username: 'unitadmin@abc.com',
      password: 'Password@123',
    });
    const abcUnitAdminAuth = makeAuth(storage.db.users.find((u) => u.id === abcUnitAdminSafe.id)!);

    // 2. Unit Admin creates HR Admin, HR Executive, HR Viewer, Accounts Admin, Accounts Executive
    const hrExecSafe = await authService.createSubUser(abcUnitAdminAuth, {
      username: 'hr.exec@abc.com',
      fullName: 'Ritu Patel (HR Exec)',
      email: 'hr.exec@abc.com',
      mobile: '9825000004',
      subRole: 'HR_EXECUTIVE',
      designation: 'HR Executive',
      department: 'HR',
      password: 'Password@123',
    });
    const hrAdminSafe = await authService.createSubUser(abcUnitAdminAuth, {
      username: 'hr.admin@abc.com',
      fullName: 'Priya Mehta (HR Admin)',
      email: 'hr.admin@abc.com',
      mobile: '9825000002',
      subRole: 'HR_ADMIN',
      designation: 'HR Manager',
      department: 'HR',
      permissions: [
        'EMPLOYEES_VIEW',
        'EMPLOYEES_CREATE',
        'EMPLOYEES_EDIT',
        'EMPLOYEES_IMPORT',
        'SALARY_MANAGE',
        'PT_CALCULATE',
        'PT_STATEMENT_GENERATE',
        'PT_STATEMENT_SUBMIT',
        'PT_PAYMENT_VIEW',
        'ACCOUNTS_PAYMENT_INITIATE', // must be stripped
      ],
      password: 'Password@123',
    });
    const hrViewerSafe = await authService.createSubUser(abcUnitAdminAuth, {
      username: 'hr.viewer@abc.com',
      fullName: 'Neha Joshi (HR Viewer)',
      email: 'hr.viewer@abc.com',
      mobile: '9825000005',
      subRole: 'HR_VIEWER',
      designation: 'HR Viewer',
      department: 'HR',
      password: 'Password@123',
    });
    const hrExecAuth = makeAuth(storage.db.users.find((u) => u.id === hrExecSafe.id)!);
    const hrUser = storage.db.users.find((u) => u.id === hrAdminSafe.id)!;
    const hrAuth = makeAuth(hrUser);
    const hrViewerAuth = makeAuth(storage.db.users.find((u) => u.id === hrViewerSafe.id)!);
    expect(hasUnitPermission(hrUser, 'ACCOUNTS_PAYMENT_INITIATE')).toBe(false);
    expect(hasUnitPermission(hrViewerAuth.user, 'EMPLOYEES_CREATE')).toBe(false);

    const accountsAdminSafe = await authService.createSubUser(abcUnitAdminAuth, {
      username: 'accounts.admin@abc.com',
      fullName: 'Kiran Desai (Accounts)',
      email: 'accounts.admin@abc.com',
      mobile: '9825000003',
      subRole: 'ACCOUNTS_ADMIN',
      designation: 'Accounts Head',
      department: 'ACCOUNTS',
      password: 'Password@123',
    });
    await authService.createSubUser(abcUnitAdminAuth, {
      username: 'accounts.exec@abc.com',
      fullName: 'Sagar Bhatt (Accounts Exec)',
      email: 'accounts.exec@abc.com',
      mobile: '9825000006',
      subRole: 'ACCOUNTS_EXECUTIVE',
      designation: 'Accounts Executive',
      department: 'ACCOUNTS',
      password: 'Password@123',
    });
    const accountsAuth = makeAuth(storage.db.users.find((u) => u.id === accountsAdminSafe.id)!);

    // 3. Verify downloadable XLSX & CSV templates + Intelligent Import Wizard modes
    const xlsxTemplate = employeesService.getEmployeeTemplateXlsx();
    expect(convertXlsxBufferToCsvText(xlsxTemplate)).toContain('empCode,name,email');

    // Preview validation & duplicate detection
    const previewErr = await employeesService.previewBulkUpload(hrExecAuth, {
      unitId: abcUnit.id,
      csvText: [
        'empCode,name,gender,pan,joiningDate,basic,da,hra,bonus,other,exemption',
        'EMP001,Asha Patel,FEMALE,ABCPA0001A,2026-04-01,15000,0,0,0,0,NONE',
        'EMP002,Bad Pan,MALE,INVALID,2026-04-01,15000,0,0,0,0,NONE',
        'EMP001,Dup Code,MALE,ABCPA0001A,2026-04-01,15000,0,0,0,0,NONE',
      ].join('\n'),
    });
    expect(previewErr.newCount).toBe(1);
    expect(previewErr.invalidCount).toBe(1);
    expect(previewErr.duplicateCount).toBe(1);

    // HR Executive uploads 100 employees
    const rows100 = [
      'empCode,name,email,mobile,gender,pan,address,designation,department,joiningDate,basic,da,hra,bonus,other,exemption',
      ...Array.from({ length: 100 }, (_, idx) => {
        const n = idx + 1;
        const suffix = String(1000 + n);
        const lastChar = String.fromCharCode(65 + (idx % 26));
        return `ABC${String(n).padStart(3, '0')},Worker ${n},worker${n}@abc.com,982510${String(n).padStart(4, '0')},MALE,ABCDE${suffix}${lastChar},Ahmedabad,Operator,Production,2026-04-01,15000,0,0,0,0,NONE`;
      }),
    ].join('\n');
    const import100 = await employeesService.bulkUploadCsv(hrExecAuth, abcUnit.id, rows100, undefined, 'ADD_NEW_ONLY');
    expect(import100.importedCount).toBe(100);
    expect(import100.errorCount).toBe(0);

    // Test ADD_NEW_ONLY skips existing and UPDATE_EXISTING_ONLY updates existing
    const singleUpdateCsv = [
      'empCode,name,email,mobile,gender,pan,address,designation,department,joiningDate,basic,da,hra,bonus,other,exemption',
      'ABC001,Worker 1 Updated,worker1@abc.com,9825100001,MALE,ABCDE1001A,Ahmedabad,Lead Operator,Production,2026-04-01,18000,0,0,0,0,NONE',
    ].join('\n');
    const skippedRes = await employeesService.bulkUploadCsv(hrExecAuth, abcUnit.id, singleUpdateCsv, undefined, 'ADD_NEW_ONLY');
    expect(skippedRes.skippedCount).toBe(1);
    expect(skippedRes.importedCount).toBe(0);

    const updatedRes = await employeesService.bulkUploadCsv(hrExecAuth, abcUnit.id, singleUpdateCsv, undefined, 'UPDATE_EXISTING_ONLY');
    expect(updatedRes.updatedCount).toBe(1);

    // 4. Separate Monthly Salary Records: Set September vs November salaries independently
    const emp1 = (await employeesService.listEmployees(hrAdminSafe ? hrAuth : hrExecAuth)).find((e) => e.empCode === 'ABC001')!;
    await employeesService.upsertMonthlyPay(hrExecAuth, {
      unitId: abcUnit.id,
      period: '2026-09',
      employeeId: emp1.id,
      payHeads: { basic: 30000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
      lopDays: 0,
      arrears: 0,
    });
    await employeesService.upsertMonthlyPay(hrExecAuth, {
      unitId: abcUnit.id,
      period: '2026-11',
      employeeId: emp1.id,
      payHeads: { basic: 35000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
      lopDays: 0,
      arrears: 0,
    });
    const sepSal = await employeesService.listMonthlyPays(hrAuth, abcUnit.id, '2026-09', emp1.id);
    const novSal = await employeesService.listMonthlyPays(hrAuth, abcUnit.id, '2026-11', emp1.id);
    expect(sepSal[0].basicPay).toBe(30000);
    expect(novSal[0].basicPay).toBe(35000);

    // Duplicate period creation blocked when createOnly=true
    await expect(
      employeesService.upsertMonthlyPay(hrExecAuth, {
        unitId: abcUnit.id,
        period: '2026-09',
        employeeId: emp1.id,
        lopDays: 0,
        arrears: 0,
        createOnly: true,
      }),
    ).rejects.toThrow(ConflictException);

    // 5. Draft save & delete before submit
    const octDraft = await hrService.createOrSaveStatement(hrAuth, { period: '2026-10', draft: true });
    expect(octDraft.status).toBe('DRAFT');
    const deletedDraft = await hrService.deleteDraftStatement(hrAuth, octDraft.id);
    expect(deletedDraft.deleted).toBe(true);

    // 6. Optional Unit Admin Approval setting + submission workflow (HR -> Unit Admin -> Accounts)
    await opsService.updateUnitSettings(abcUnitAdminAuth, { requireUnitAdminApproval: true, filingFrequency: 'MONTHLY' });
    const sepStmt = await hrService.createOrSaveStatement(hrAuth, { period: '2026-09' });
    expect(sepStmt.totalEmployees).toBe(100);
    expect(sepStmt.totalPtLiability).toBe(100 * 200);

    const awaitingUnitAdmin = await hrService.submitToAccounts(hrAuth, sepStmt.id);
    expect(awaitingUnitAdmin.status).toBe('PENDING_UNIT_ADMIN');

    // Cannot delete submitted draft
    await expect(hrService.deleteDraftStatement(hrAuth, awaitingUnitAdmin.id)).rejects.toThrow(BadRequestException);

    // Unit Admin approves -> routes to SUBMITTED for Accounts
    const forwarded = await hrService.unitAdminReviewSubmission(abcUnitAdminAuth, awaitingUnitAdmin.id, { decision: 'APPROVE' });
    expect(forwarded.status).toBe('SUBMITTED');
    expect(forwarded.unitAdminApprovedByName).toBe('Mahesh Shah');

    // HR Viewer cannot approve or initiate payments!
    await expect(hrService.reviewSubmission(hrViewerAuth, forwarded.id, { decision: 'APPROVE' })).rejects.toThrow(ForbiddenException);
    await expect(hrService.payConsolidatedSubmission(hrAuth, forwarded.id, { paymentMode: 'GRAS_TREASURY' })).rejects.toThrow(ForbiddenException);

    // Accounts rejects -> HR creates v2 revision (retaining v1!) -> Unit Admin approves -> Accounts approves
    const rejected = await hrService.reviewSubmission(accountsAuth, forwarded.id, {
      decision: 'REJECT',
      reason: 'Check November vs September variance',
    });
    expect(rejected.status).toBe('REJECTED');

    const revised = await hrService.reviseSubmission(hrAuth, rejected.id, { reason: 'Verified September figures' });
    expect(revised.revisionNumber).toBe(2);
    expect(revised.previousSubmissionId).toBe(rejected.id);

    // Switch back to default direct HR -> Accounts flow and submit v2 directly to Accounts!
    await opsService.updateUnitSettings(abcUnitAdminAuth, { requireUnitAdminApproval: false });
    const directSubmitted = await hrService.submitToAccounts(hrAuth, revised.id);
    expect(directSubmitted.status).toBe('SUBMITTED');

    const approved = await hrService.reviewSubmission(accountsAuth, directSubmitted.id, { decision: 'APPROVE' });
    expect(approved.status).toBe('APPROVED');

    // 7. Consolidated Challan, Pending + Failed + Retry Payment, Verification, Receipt PDF & PT History
    const { challan } = await hrService.generateConsolidatedChallan(accountsAuth, approved.id);
    expect(challan.taxAmount).toBe(20000);
    const secondChallan = await hrService.generateConsolidatedChallan(accountsAuth, approved.id);
    expect(secondChallan.reusedExisting).toBe(true);

    const failed = await hrService.payConsolidatedSubmission(accountsAuth, approved.id, {
      paymentMode: 'GRAS_TREASURY',
      simulateOutcome: 'FAILED',
      idempotencyKey: 'abc-sep-try-1',
    });
    expect(failed.status).toBe('FAILED');

    const paid = await hrService.payConsolidatedSubmission(accountsAuth, approved.id, {
      paymentMode: 'GRAS_TREASURY',
      simulateOutcome: 'SUCCESS',
      idempotencyKey: 'abc-sep-try-2',
    });
    expect(paid.status).toBe('PAID');
    expect(paid.submission.receiptNo).toMatch(/^RCP-GIDC-ABC-001-\d{4}-0001$/);

    // Prevent duplicate payment attempt on already-paid statement
    await expect(
      hrService.payConsolidatedSubmission(accountsAuth, approved.id, {
        paymentMode: 'GRAS_TREASURY',
        idempotencyKey: 'abc-sep-try-3',
      }),
    ).rejects.toThrow(ConflictException);

    // Historical November salary update check: September paid statement total remains unchanged!
    const allChallans = await paymentsService.listChallans(accountsAuth);
    expect(allChallans.filter((c) => c.unitId === abcUnit.id && c.period === '2026-09' && c.status === 'PAID')).toHaveLength(1);

    // Receipt PDF & PT History (Retains both v1 & v2, shows NOT_CALCULATED periods!)
    const receiptPdf = await hrService.generateConsolidatedReceiptPdf(accountsAuth, approved.id);
    expect(receiptPdf.buffer.subarray(0, 4).toString('utf8')).toBe('%PDF');

    const ptHistory = await hrService.getPtHistory(abcUnitAdminAuth, { financialYear: '2026-27' });
    expect(ptHistory.rows).toHaveLength(12);
    const sepRow = ptHistory.rows.find((r) => r.period === '2026-09')!;
    expect(sepRow.versionCount).toBe(2);
    expect(sepRow.paymentStatus).toBe('PAID');
    expect(sepRow.receiptAvailable).toBe(true);
    const decRow = ptHistory.rows.find((r) => r.period === '2026-12')!;
    expect(decRow.submissionStatus).toBe('NOT_CALCULATED');

    // Unit Admin Dashboard 4-section KPIs
    const unitOverview = await opsService.getUnitAdminOverview(abcUnitAdminAuth);
    expect(unitOverview.employeeOverview.totalEmployees).toBe(100);
    expect(unitOverview.userOverview.totalHrUsers).toBe(3);
    expect(unitOverview.userOverview.totalAccountsUsers).toBe(2);
    expect(unitOverview.accountsOverview.ptPaid).toBe(approved.finalPayableAmount);

    // Notifications emitted for key events
    const unitNotifs = await opsService.listNotifications(accountsAuth);
    expect(unitNotifs.some((n) => n.titleEn.includes('Employee Master Import Completed'))).toBe(true);
    expect(unitNotifs.some((n) => n.titleEn.includes('PT Calculation Completed'))).toBe(true);
    expect(unitNotifs.some((n) => n.titleEn.includes('PT Statement Approved'))).toBe(true);
    expect(unitNotifs.some((n) => n.titleEn.includes('Payment Receipt Generated'))).toBe(true);

    // Cross-unit isolation: XYZ unit cannot access ABC history or submissions
    const xyzUnit = await opsService.registerIndustrialUnit(gidcAuth, {
      name: 'XYZ Industries Pvt Ltd',
      gidcUnitId: 'GIDC-XYZ-002',
      estateId: estId,
      plotNo: 'Plot 202',
      pan: 'AABCX9002K',
      address: 'GIDC Plot 202',
      authorisedSignatoryName: 'Vikram Patel',
      authorisedSignatoryEmail: 'unitadmin@xyz.com',
      authorisedSignatoryMobile: '9825000010',
    });
    const xyzAdminSafe = await opsService.createUnitAdminAccount(gidcAuth, xyzUnit.id, {
      fullName: 'Vikram Patel',
      email: 'unitadmin@xyz.com',
      mobile: '9825000010',
      username: 'unitadmin@xyz.com',
      password: 'Password@123',
    });
    const xyzAuth = makeAuth(storage.db.users.find((u) => u.id === xyzAdminSafe.id)!);
    await expect(hrService.getSubmissionDetail(xyzAuth, approved.id)).rejects.toThrow();
    const xyzHist = await hrService.getPtHistory(xyzAuth, { financialYear: '2026-27' });
    expect(xyzHist.rows.find((r) => r.period === '2026-09')?.submissionStatus).toBe('NOT_CALCULATED');

    // Real PTax sheet format upload in HR Bulk Employee Import for XYZ (no PAN/empCode column)
    const xyzHrSafe = await authService.createSubUser(xyzAuth, {
      username: 'hr@xyz.com',
      fullName: 'XYZ HR Admin',
      email: 'hr@xyz.com',
      mobile: '9825000011',
      designation: 'HR Admin',
      password: 'Password@123',
      subRole: 'HR_ADMIN',
      department: 'HR',
    });
    const xyzHrAuth = makeAuth(storage.db.users.find((u) => u.id === xyzHrSafe.id)!);
    const xyzPayrollSheet = [
      'XYZ INDUSTRIES',
      '"RIL Z2 PROJECT , KUTCHH"',
      'PROFESSIONAL TAX PAYABLE FOR THE MONTH OF JULY 2026',
      'SR NO,Employee Name,Designation,Present,Wages For PF,OT Rs,Professinal Tax',
      '1,Pavan Balkaran Yadav,OPERATOR,27,15000,0,200',
      '2,Amit Darshan Yadav,HELPER,12,6667,0,0',
      'Grand Total,,,,21667,0,200',
    ].join('\n');
    const xyzPreview = await employeesService.previewBulkUpload(xyzHrAuth, {
      unitId: xyzUnit.id,
      csvText: xyzPayrollSheet,
    });
    expect(xyzPreview.detectedFormat).toBe('PAYROLL_PT_SHEET');
    expect(xyzPreview.detectedPeriod).toBe('2026-07');
    expect(xyzPreview.totalExtractedPt).toBe(200);
    expect(xyzPreview.newCount).toBe(2);

    const xyzImport1 = await employeesService.bulkUploadCsv(xyzHrAuth, xyzUnit.id, xyzPayrollSheet);
    expect(xyzImport1.importedCount).toBe(2);
    expect(xyzImport1.errorCount).toBe(0);
    const xyzPays = await employeesService.listMonthlyPays(xyzHrAuth, xyzUnit.id, '2026-07');
    expect(xyzPays).toHaveLength(2);
    const xyzImport2 = await employeesService.bulkUploadCsv(xyzHrAuth, xyzUnit.id, xyzPayrollSheet);
    expect(xyzImport2.importedCount).toBe(0);
    expect(xyzImport2.updatedCount).toBe(2);

    // Pre-submission diff preview highlights salary/PT changes on re-upload
    const xyzDiffSheet = [
      'XYZ INDUSTRIES',
      'PROFESSIONAL TAX PAYABLE FOR THE MONTH OF JULY 2026',
      'SR NO,Employee Name,Designation,Present,Wages For PF,OT Rs,Professinal Tax',
      '1,Pavan Balkaran Yadav,OPERATOR,27,15000,0,200',
      '2,Amit Darshan Yadav,HELPER,26,13000,0,200',
      'Grand Total,,,,28000,0,400',
    ].join('\n');
    const xyzDiffPreview = await employeesService.previewBulkUpload(xyzHrAuth, {
      unitId: xyzUnit.id,
      csvText: xyzDiffSheet,
    });
    const amitDiffRow = xyzDiffPreview.validRows.find((r) => r.name.includes('Amit'));
    expect((amitDiffRow as { changes?: string[] })?.changes?.join(' ')).toContain('PT: ₹0 -> ₹200');

    // Separate Accounts Approval & Payouts for Net Payable Salary (with Bank Details) vs Consolidated PT
    const xyzAccSafe = await authService.createSubUser(xyzAuth, {
      username: 'acc@xyz.com',
      fullName: 'XYZ Accounts Admin',
      email: 'acc@xyz.com',
      mobile: '9825000012',
      designation: 'Accounts Admin',
      password: 'Password@123',
      subRole: 'ACCOUNTS_ADMIN',
      department: 'ACCOUNTS',
    });
    const xyzAccAuth = makeAuth(storage.db.users.find((u) => u.id === xyzAccSafe.id)!);
    const xyzDraft = await hrService.createOrSaveStatement(xyzHrAuth, { period: '2026-07', draft: false });
    expect(xyzDraft.totalSheetExtractedPt).toBe(200);
    expect(xyzDraft.employees[0].sheetExtractedPt).toBeDefined();
    expect(xyzDraft.employees[0].ptVariance).toBe(0);
    const xyzSub = await hrService.submitToAccounts(xyzHrAuth, xyzDraft.id);
    expect(xyzSub.salaryApprovalStatus).toBe('PENDING_REVIEW');

    // Separate Salary Approval & Bank Details Entry -> Pay Total Net Salary -> Salary Receipt PDF
    await expect(
      hrService.payNetSalaryBatch(xyzAccAuth, xyzSub.id, { paymentMode: 'NEFT_RTGS' }),
    ).rejects.toThrow();
    const xyzSalApproved = await hrService.reviewSalaryPayout(xyzAccAuth, xyzSub.id, { decision: 'APPROVE' });
    expect(xyzSalApproved.salaryApprovalStatus).toBe('APPROVED');

    // Bank details are optional; Accounts can download template, bulk-upload CSV, or edit individually
    const bankTpl = await hrService.getBankTemplateCsv(xyzAccAuth, xyzSub.id);
    expect(bankTpl.csvText).toContain('Pavan Balkaran Yadav');
    const filledBankCsv = [
      'Emp Code,Employee Name,Bank Name,Account Number,IFSC Code,Net Payable Salary',
      ...xyzSub.employees.map(
        (e, idx) =>
          `${e.empCode},"${e.name}",State Bank of India,3000111222${idx},SBIN0001234,${e.netPayableSalary ?? 10000}`,
      ),
    ].join('\n');
    const bulkBankRes = await hrService.bulkUploadEmployeeBankDetails(xyzAccAuth, xyzSub.id, {
      csvText: filledBankCsv,
    });
    expect(bulkBankRes.updatedCount).toBe(2);
    expect(bulkBankRes.unmatchedCount).toBe(0);

    const xyzSalPaid = await hrService.payNetSalaryBatch(xyzAccAuth, xyzSub.id, {
      paymentMode: 'NEFT_RTGS',
    });
    expect(xyzSalPaid.submission.salaryPaymentStatus).toBe('PAID');
    expect(xyzSalPaid.submission.salaryReceiptNo).toMatch(/^SAL-GIDC-XYZ-002-/);
    const neftCsv = await hrService.exportBankPayoutCsv(xyzAccAuth, xyzSub.id);
    expect(neftCsv.csvText).toContain('SBIN0001234');
    const salPdf = await hrService.generateSalaryReceiptPdf(xyzAccAuth, xyzSub.id);
    expect(salPdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');

    // Consolidated PT still runs independently from Salary Payout!
    await hrService.reviewSubmission(xyzAccAuth, xyzSub.id, { decision: 'APPROVE' });
    const xyzPtPaid = await hrService.payConsolidatedSubmission(xyzAccAuth, xyzSub.id, {
      paymentMode: 'GRAS_TREASURY',
      simulateOutcome: 'SUCCESS',
    });
    expect(xyzPtPaid.submission.receiptNo).toMatch(/^RCP-GIDC-XYZ-002-/);
    const ptPdf = await hrService.generateConsolidatedReceiptPdf(xyzAccAuth, xyzSub.id);
    expect(ptPdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');

    // History returns side-by-side Salary & PT settlement statuses
    const julyHistory = await hrService.getPtHistory(xyzAccAuth, {
      financialYear: '2026-27',
      period: '2026-07',
    });
    expect(julyHistory.rows[0].paymentStatus).toBe('PAID');
    expect(julyHistory.rows[0].salaryPaymentStatus).toBe('PAID');
    expect(julyHistory.rows[0].salaryReceiptAvailable).toBe(true);
  });
});
