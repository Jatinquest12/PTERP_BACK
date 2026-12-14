import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { hasUnitPermission } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  ChallanRecord,
  EmployeeRecord,
  HrPtSubmissionEmployeeItem,
  HrPtSubmissionRecord,
  HrPtSubmissionStatus,
  NotificationItem,
  UnitMaster,
  UnitPermission,
} from '../common/types.js';
import { assertProductionDependencies } from '../common/production-readiness.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import {
  WorkflowPersistenceService,
  type WorkflowEntityType,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';
import { EmployeePersistenceService } from '../employees/employee-persistence.service.js';
import { EngineService } from '../engine/engine.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import {
  amountInEnglishWords,
  formatPeriodMonthYearUpper,
  formatReceiptDateDDMMYYYY,
  registerReceiptFonts,
} from '../payments/pt-form4-receipt.util.js';

function computeFinancialYear(period: string): string {
  const [year, month] = period.split('-').map(Number);
  if (!year || !month) return '2026-27';
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

function formatAssessmentMonth(period: string): string {
  const [year, month] = period.split('-').map(Number);
  if (!year || !month) return period;
  return new Intl.DateTimeFormat('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

function formatInr(amount: number): string {
  return `Rs. ${amount.toLocaleString('en-IN')}`;
}

async function renderPdfBuffer(
  build: (doc: PDFKit.PDFDocument) => void,
  opts?: { size?: 'A4' | 'A5'; layout?: 'portrait' | 'landscape'; margin?: number },
): Promise<Buffer> {
  const m = opts?.margin ?? 38;
  const doc = new PDFDocument({
    size: opts?.size ?? 'A4',
    layout: opts?.layout ?? 'portrait',
    margins: { top: m, right: m, bottom: m, left: m },
  });
  const chunks: Buffer[] = [];
  return new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    build(doc);
    doc.end();
  });
}

@Injectable()
export class HrSubmissionsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly engine: EngineService,
    private readonly payments: PaymentsService,
    @Optional() private readonly empPersistence?: EmployeePersistenceService,
    @Optional() private readonly masterPersistence?: GidcMasterPersistenceService,
    @Optional() private readonly workflowPersistence?: WorkflowPersistenceService,
  ) {
    assertProductionDependencies('HrSubmissionsService', {
      empPersistence,
      masterPersistence,
      workflowPersistence,
    });
  }

  private listWorkflow<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    fallback: T[],
  ): Promise<T[]> {
    return this.workflowPersistence
      ? this.workflowPersistence.list<T>(entityType)
      : Promise.resolve(fallback);
  }

  private async findSubmission(id: string): Promise<HrPtSubmissionRecord | undefined> {
    if (this.workflowPersistence) {
      return this.workflowPersistence.find<HrPtSubmissionRecord>(
        'HR_PT_SUBMISSION',
        id,
      );
    }
    return this.storage.db.hrPtSubmissions.find((s) => s.id === id);
  }

  private async saveSubmission(record: HrPtSubmissionRecord, isNew = false): Promise<void> {
    if (this.workflowPersistence) {
      if (isNew) {
        await this.workflowPersistence.insert('HR_PT_SUBMISSION', record);
      } else {
        await this.workflowPersistence.save('HR_PT_SUBMISSION', record);
      }
      return;
    }
    if (isNew) {
      this.storage.db.hrPtSubmissions.unshift(record);
    } else {
      const idx = this.storage.db.hrPtSubmissions.findIndex((s) => s.id === record.id);
      if (idx >= 0) this.storage.db.hrPtSubmissions[idx] = record;
    }
    this.storage.save();
  }

  private async notifyUnit(
    unitId: string,
    title: string,
    message: string,
    recordRef?: string,
    channel: NotificationItem['channel'] = 'IN_APP',
  ) {
    const item: NotificationItem = {
      id: `NOTIF-${randomUUID()}`,
      unitId,
      targetRole: 'UNIT',
      channel,
      titleEn: title,
      titleGu: title,
      bodyEn: message,
      bodyGu: message,
      deliveryStatus: 'DELIVERED',
      ...(recordRef ? { recordRef } : {}),
      createdAt: new Date().toISOString(),
      read: false,
    };
    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('NOTIFICATION', item);
    } else {
      this.storage.db.notifications.unshift(item);
      this.storage.save();
    }
  }

  private assertUnitActor(
    auth: AuthenticatedContext,
    anyPermissionOf: UnitPermission[],
    targetUnitId?: string,
  ): string {
    if (auth.effectiveRole !== 'UNIT' || !auth.user.unitId) {
      throw new ForbiddenException('Access limited to authenticated Industrial Unit users');
    }
    if (targetUnitId && targetUnitId !== auth.user.unitId) {
      throw new ForbiddenException('Cross-unit data access is strictly prohibited');
    }
    const allowed = anyPermissionOf.some((perm) =>
      hasUnitPermission(auth.user, perm),
    );
    if (!allowed) {
      throw new ForbiddenException(
        `Missing required unit permission (${anyPermissionOf.join(' or ')})`,
      );
    }
    return auth.user.unitId;
  }

  private async getUnitMaster(unitId: string): Promise<UnitMaster> {
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId)
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Industrial unit not found');
    return unit;
  }

  private async getEstateName(estateId: string): Promise<string> {
    const estates = this.masterPersistence
      ? await this.masterPersistence.listEstateMasters()
      : this.storage.db.estates;
    return estates.find((e) => e.id === estateId)?.nameEn ?? estateId;
  }

  async getHrDashboard(auth: AuthenticatedContext) {
    const unitId = this.assertUnitActor(auth, [
      'EMPLOYEES_VIEW',
      'PT_CALCULATE',
      'UNIT_REPORTS_VIEW',
    ]);
    const [employees, submissions] = await Promise.all([
      this.empPersistence
        ? this.empPersistence.listEmployees([unitId])
        : Promise.resolve(
            this.storage.db.employees.filter((e) => e.unitId === unitId),
          ),
      this.listWorkflow<HrPtSubmissionRecord>(
        'HR_PT_SUBMISSION',
        this.storage.db.hrPtSubmissions,
      ),
    ]);

    const unitSubmissions = submissions.filter((s) => s.unitId === unitId);
    const activeEmployees = employees.filter((e) => e.status === 'ACTIVE');
    const inactiveEmployees = employees.filter((e) => e.status !== 'ACTIVE');
    const now = new Date();
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const newlyJoinedEmployees = employees.filter(
      (e) => e.joiningDate >= sixtyDaysAgo,
    ).length;
    const employeesWhoLeft = employees.filter(
      (e) => Boolean(e.leavingDate) || e.status !== 'ACTIVE',
    ).length;
    const totalMonthlySalary = activeEmployees.reduce(
      (sum, e) =>
        sum +
        e.payHeads.basic +
        e.payHeads.da +
        e.payHeads.hra +
        e.payHeads.bonus +
        e.payHeads.otherAllowance,
      0,
    );
    const latest = [...unitSubmissions].sort((a, b) =>
      (b.updatedAt ?? b.preparedAt).localeCompare(a.updatedAt ?? a.preparedAt),
    )[0];

    return {
      kpis: {
        totalEmployees: employees.length,
        activeEmployees: activeEmployees.length,
        inactiveEmployees: inactiveEmployees.length,
        newlyJoinedEmployees,
        employeesWhoLeft,
        totalMonthlySalary,
        monthlyPtLiability: latest?.totalPtLiability ?? 0,
        statementsGenerated: unitSubmissions.length,
        statementsSubmitted: unitSubmissions.filter(
          (s) => !['DRAFT', 'CALCULATED', 'REVISED'].includes(s.status),
        ).length,
        pendingAccountsActions: unitSubmissions.filter((s) =>
          ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'PAYMENT_PENDING'].includes(
            s.status,
          ),
        ).length,
      },
      recentSubmissions: unitSubmissions.slice(0, 6),
    };
  }

  async getAccountsDashboard(auth: AuthenticatedContext) {
    const unitId = this.assertUnitActor(auth, [
      'ACCOUNTS_SUBMISSIONS_VIEW',
      'ACCOUNTS_PAYMENT_HISTORY',
      'UNIT_REPORTS_VIEW',
    ]);
    const [submissions, challans] = await Promise.all([
      this.listWorkflow<HrPtSubmissionRecord>(
        'HR_PT_SUBMISSION',
        this.storage.db.hrPtSubmissions,
      ),
      this.listWorkflow<ChallanRecord>('CHALLAN', this.storage.db.challans),
    ]);
    const unitSubmissions = submissions.filter((s) => s.unitId === unitId);
    const unitChallans = challans.filter((c) => c.unitId === unitId);
    const currentMonth = new Date().toISOString().slice(0, 7);

    const receivedFromHr = unitSubmissions.filter(
      (s) => !['DRAFT', 'CALCULATED', 'REVISED'].includes(s.status),
    );
    const pendingPayments = unitSubmissions.filter((s) =>
      [
        'SUBMITTED',
        'UNDER_REVIEW',
        'APPROVED',
        'PAYMENT_PENDING',
        'PAYMENT_INITIATED',
      ].includes(s.status),
    );
    const paidChallans = unitChallans.filter((c) => c.status === 'PAID');
    const failedPayments = unitChallans.filter((c) => c.status === 'FAILED');

    return {
      kpis: {
        totalPtReceivedFromHr: receivedFromHr.reduce(
          (sum, s) => sum + s.totalPtLiability,
          0,
        ),
        pendingPtPayments: pendingPayments.reduce(
          (sum, s) => sum + s.finalPayableAmount,
          0,
        ),
        approvedStatements: unitSubmissions.filter(
          (s) => s.status === 'APPROVED',
        ).length,
        paymentsCompleted: paidChallans.length,
        failedPayments: failedPayments.length,
        totalPtPaidThisMonth: paidChallans
          .filter((c) => (c.paidAt ?? c.createdAt).startsWith(currentMonth))
          .reduce((sum, c) => sum + c.totalAmount, 0),
      },
      recentTransactions: unitChallans.slice(0, 8),
      pendingRequests: pendingPayments.slice(0, 8),
    };
  }

  async calculatePreview(
    auth: AuthenticatedContext,
    body: { period: string; financialYear?: string },
  ) {
    const unitId = this.assertUnitActor(auth, ['PT_CALCULATE']);
    const [unit, unitEmployees, monthlyPays, unitCalc] = await Promise.all([
      this.getUnitMaster(unitId),
      this.empPersistence
        ? this.empPersistence.listEmployees([unitId])
        : Promise.resolve(
            this.storage.db.employees.filter((e) => e.unitId === unitId),
          ),
      this.empPersistence
        ? this.empPersistence.getMonthlyPays(unitId, body.period)
        : Promise.resolve(
            this.storage.db.monthlyPays.filter(
              (m) => m.unitId === unitId && m.period === body.period,
            ),
          ),
      this.engine.calculateForAuthorizedUser(auth, {
        unitId,
        period: body.period,
      }),
    ]);

    const empMap = new Map<string, EmployeeRecord>(
      unitEmployees.map((e) => [e.id, e]),
    );
    const mpMap = new Map(monthlyPays.map((m) => [m.employeeId, m]));
    const employees: HrPtSubmissionEmployeeItem[] = unitCalc.employees.map(
      (res) => {
        const emp = res.employeeId ? empMap.get(res.employeeId) : undefined;
        const mp = res.employeeId ? mpMap.get(res.employeeId) : undefined;
        const payHeadsSnapshot =
          mp && mp.basicPay !== undefined
            ? {
                basic: mp.basicPay ?? 0,
                da: mp.daPay ?? 0,
                hra: mp.hraPay ?? 0,
                bonus: mp.bonusPay ?? 0,
                otherAllowance: mp.otherAllowancePay ?? 0,
              }
            : emp?.payHeads;
        return {
          employeeId: res.employeeId ?? emp?.id ?? res.empCode ?? res.name,
          empCode: res.empCode ?? emp?.empCode ?? '-',
          name: res.name,
          designation: emp?.designation,
          department: emp?.department,
          ...(payHeadsSnapshot ? { payHeadsSnapshot } : {}),
          ...(mp ? { arrears: mp.arrears, lopDays: mp.lopDays } : {}),
          grossMonthlyPay: res.grossMonthlyPay,
          ptLiablePay: res.ptLiablePay,
          computedPt: res.computedPt,
          exemptionCode: mp?.exemptionCode ?? emp?.exemptionCategory ?? 'NONE',
          trace: res.trace,
        };
      },
    );

    const estateName = await this.getEstateName(unit.estateId);
    const totalSalary = employees.reduce(
      (sum, item) => sum + item.ptLiablePay,
      0,
    );
    const applicableEmployees = employees.filter(
      (item) => item.computedPt > 0,
    ).length;
    const exemptedEmployees = employees.length - applicableEmployees;

    return {
      unitId: unit.id,
      unitName: unit.name,
      gidcUnitId: unit.gidcUnitId,
      estateName,
      period: body.period,
      financialYear:
        body.financialYear?.trim() || computeFinancialYear(body.period),
      ruleVersionUsed: unitCalc.ruleVersionId,
      totalEmployees: employees.length,
      applicableEmployees,
      exemptedEmployees,
      totalSalary,
      totalPtLiability: unitCalc.grossPtTax,
      lateFee: unitCalc.lateFee,
      interest: unitCalc.interest,
      creditAdjusted: unitCalc.creditUsed,
      finalPayableAmount: unitCalc.netPayable,
      formulaSummary: unitCalc.formulaSummary,
      employees,
    };
  }

  async createOrSaveStatement(
    auth: AuthenticatedContext,
    body: { period: string; financialYear?: string; remarks?: string; draft?: boolean },
  ): Promise<HrPtSubmissionRecord> {
    const unitId = this.assertUnitActor(auth, ['PT_STATEMENT_GENERATE']);
    const targetStatus: HrPtSubmissionStatus = body.draft ? 'DRAFT' : 'CALCULATED';
    const existingAll = await this.listWorkflow<HrPtSubmissionRecord>(
      'HR_PT_SUBMISSION',
      this.storage.db.hrPtSubmissions,
    );
    const activeConflict = existingAll.find(
      (s) =>
        s.unitId === unitId &&
        s.period === body.period &&
        !['REJECTED', 'REVISED'].includes(s.status),
    );
    if (activeConflict) {
      if (['DRAFT', 'CALCULATED'].includes(activeConflict.status)) {
        const calc = await this.calculatePreview(auth, body);
        const now = new Date().toISOString();
        const updated: HrPtSubmissionRecord = {
          ...activeConflict,
          financialYear: calc.financialYear,
          ruleVersionUsed: calc.ruleVersionUsed,
          totalEmployees: calc.totalEmployees,
          applicableEmployees: calc.applicableEmployees,
          exemptedEmployees: calc.exemptedEmployees,
          totalSalary: calc.totalSalary,
          totalPtLiability: calc.totalPtLiability,
          lateFee: calc.lateFee,
          interest: calc.interest,
          creditAdjusted: calc.creditAdjusted,
          finalPayableAmount: calc.finalPayableAmount,
          employees: calc.employees,
          status: targetStatus,
          updatedAt: now,
          history: [
            {
              at: now,
              actorId: auth.user.id,
              actorName: auth.user.fullName,
              action: body.draft ? 'DRAFT_UPDATED' : 'RECALCULATED',
              note: body.remarks ?? 'Recalculated consolidated PT statement',
            },
            ...activeConflict.history,
          ],
        };
        await this.saveSubmission(updated, false);
        return updated;
      }
      throw new ConflictException(
        `An active consolidated PT statement (${activeConflict.submissionNo}) already exists for ${body.period} with status ${activeConflict.status}.`,
      );
    }

    const calc = await this.calculatePreview(auth, body);
    const now = new Date().toISOString();
    const priorForPeriod = existingAll.filter(
      (s) => s.unitId === unitId && s.period === body.period,
    );
    const revisionNumber =
      priorForPeriod.length > 0
        ? Math.max(...priorForPeriod.map((s) => s.revisionNumber)) + 1
        : 1;
    const seq = String(
      existingAll.filter((s) => s.unitId === unitId).length + 1,
    ).padStart(4, '0');

    const record: HrPtSubmissionRecord = {
      id: `HRSUB-${randomUUID()}`,
      submissionNo: `SUB-${calc.gidcUnitId}-${body.period.replace('-', '')}-${seq}`,
      unitId: calc.unitId,
      unitName: calc.unitName,
      gidcUnitId: calc.gidcUnitId,
      estateName: calc.estateName,
      financialYear: calc.financialYear,
      period: calc.period,
      ruleVersionUsed: calc.ruleVersionUsed,
      totalEmployees: calc.totalEmployees,
      applicableEmployees: calc.applicableEmployees,
      exemptedEmployees: calc.exemptedEmployees,
      totalSalary: calc.totalSalary,
      totalPtLiability: calc.totalPtLiability,
      lateFee: calc.lateFee,
      interest: calc.interest,
      creditAdjusted: calc.creditAdjusted,
      finalPayableAmount: calc.finalPayableAmount,
      status: targetStatus,
      revisionNumber,
      employees: calc.employees,
      preparedByUserId: auth.user.id,
      preparedByName: auth.user.fullName,
      preparedAt: now,
      updatedAt: now,
      history: [
        {
          at: now,
          actorId: auth.user.id,
          actorName: auth.user.fullName,
          action: body.draft ? 'DRAFT_SAVED' : 'CALCULATED',
          note:
            body.remarks ??
            'Consolidated PT statement calculated via rules engine',
        },
      ],
    };

    await this.saveSubmission(record, true);
    await this.notifyUnit(
      unitId,
      `PT Calculation Completed (${record.submissionNo})`,
      `HR calculated employee-wise PT for ${formatAssessmentMonth(record.period)} (${record.totalEmployees} employees, Total PT ${formatInr(record.totalPtLiability)}).`,
      record.id,
    );
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'HR_PT_STATEMENT_CREATED',
      entityType: 'HrPtSubmission',
      entityId: record.id,
      summary: `Generated consolidated PT statement ${record.submissionNo} for ${record.period} (${formatInr(record.totalPtLiability)})`,
    });
    return record;
  }

  async deleteDraftStatement(
    auth: AuthenticatedContext,
    id: string,
  ): Promise<{ deleted: boolean; submissionNo: string }> {
    const unitId = this.assertUnitActor(auth, ['PT_STATEMENT_GENERATE']);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    if (!['DRAFT', 'CALCULATED'].includes(record.status)) {
      throw new BadRequestException(
        `Statement ${record.submissionNo} is ${record.status} and cannot be deleted. Only unsubmitted drafts can be deleted.`,
      );
    }
    if (this.workflowPersistence) {
      await this.workflowPersistence.delete('HR_PT_SUBMISSION', id);
    } else {
      const idx = this.storage.db.hrPtSubmissions.findIndex((s) => s.id === id);
      if (idx >= 0) this.storage.db.hrPtSubmissions.splice(idx, 1);
      this.storage.save();
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'HR_PT_DRAFT_DELETED',
      entityType: 'HrPtSubmission',
      entityId: id,
      summary: `Deleted unsubmitted PT statement draft ${record.submissionNo}`,
    });
    return { deleted: true, submissionNo: record.submissionNo };
  }

  async submitToAccounts(
    auth: AuthenticatedContext,
    id: string,
    body?: { remarks?: string },
  ): Promise<HrPtSubmissionRecord> {
    const unitId = this.assertUnitActor(auth, ['PT_STATEMENT_SUBMIT']);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    if (!['DRAFT', 'CALCULATED'].includes(record.status)) {
      throw new BadRequestException(
        `Statement ${record.submissionNo} cannot be submitted in status ${record.status}`,
      );
    }

    const unit = await this.getUnitMaster(unitId);
    const requiresUnitAdmin = Boolean(unit.requireUnitAdminApproval);
    const now = new Date().toISOString();
    record.status = requiresUnitAdmin ? 'PENDING_UNIT_ADMIN' : 'SUBMITTED';
    record.submittedByUserId = auth.user.id;
    record.submittedByName = auth.user.fullName;
    record.submittedAt = now;
    record.updatedAt = now;
    record.history.unshift({
      at: now,
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: requiresUnitAdmin ? 'SUBMITTED_FOR_UNIT_ADMIN_APPROVAL' : 'SUBMITTED_TO_ACCOUNTS',
      note:
        body?.remarks ??
        (requiresUnitAdmin
          ? 'Submitted for optional Unit Admin pre-approval'
          : 'Submitted consolidated PT statement to Accounts'),
    });

    await this.saveSubmission(record, false);
    if (requiresUnitAdmin) {
      await this.notifyUnit(
        unitId,
        `PT Statement Awaiting Unit Admin Approval (${record.submissionNo})`,
        `HR submitted ${record.submissionNo} for ${formatAssessmentMonth(record.period)} (${formatInr(record.totalPtLiability)}) for Unit Admin review before routing to Accounts.`,
        record.id,
      );
    } else {
      await this.notifyUnit(
        unitId,
        `PT Statement Submitted (${record.submissionNo})`,
        `HR submitted consolidated PT statement for ${formatAssessmentMonth(record.period)} (${record.totalEmployees} employees, Total PT ${formatInr(record.totalPtLiability)}).`,
        record.id,
      );
      await this.notifyUnit(
        unitId,
        `PT Statement Received by Accounts (${record.submissionNo})`,
        `Accounts Action Required: Review ${record.submissionNo} for ${formatAssessmentMonth(record.period)} (${formatInr(record.totalPtLiability)}).`,
        record.id,
      );
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: requiresUnitAdmin ? 'HR_PT_SUBMITTED_TO_UNIT_ADMIN' : 'HR_PT_SUBMITTED_TO_ACCOUNTS',
      entityType: 'HrPtSubmission',
      entityId: record.id,
      summary: `HR submitted PT statement ${record.submissionNo} (${formatInr(record.totalPtLiability)}) -> ${record.status}`,
    });
    return record;
  }

  async unitAdminReviewSubmission(
    auth: AuthenticatedContext,
    id: string,
    body: { decision: 'APPROVE' | 'REJECT'; reason?: string },
  ): Promise<HrPtSubmissionRecord> {
    const unitId = this.assertUnitActor(auth, ['UNIT_USERS_MANAGE', 'UNIT_ROLES_MANAGE']);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    if (record.status !== 'PENDING_UNIT_ADMIN') {
      throw new BadRequestException(
        `Statement ${record.submissionNo} is not awaiting Unit Admin approval (status: ${record.status}).`,
      );
    }
    if (body.decision === 'REJECT' && !body.reason?.trim()) {
      throw new BadRequestException('Rejection reason is required.');
    }

    const now = new Date().toISOString();
    if (body.decision === 'APPROVE') {
      record.status = 'SUBMITTED';
      record.unitAdminApprovedByUserId = auth.user.id;
      record.unitAdminApprovedByName = auth.user.fullName;
      record.unitAdminApprovedAt = now;
      record.updatedAt = now;
      record.history.unshift({
        at: now,
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        action: 'UNIT_ADMIN_APPROVED',
        note: body.reason?.trim() || 'Unit Admin approved; forwarded to Accounts',
      });
      await this.saveSubmission(record, false);
      await this.notifyUnit(
        unitId,
        `PT Statement Received by Accounts (${record.submissionNo})`,
        `Unit Admin approved ${record.submissionNo} (${formatInr(record.totalPtLiability)}) and routed it to Accounts for review & payment.`,
        record.id,
      );
    } else {
      record.status = 'REJECTED';
      record.rejectionReason = body.reason?.trim();
      record.updatedAt = now;
      record.history.unshift({
        at: now,
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        action: 'UNIT_ADMIN_REJECTED',
        note: body.reason?.trim() || 'Rejected by Unit Admin',
      });
      await this.saveSubmission(record, false);
      await this.notifyUnit(
        unitId,
        `PT Statement Rejected by Unit Admin (${record.submissionNo})`,
        `Unit Admin returned ${record.submissionNo} to HR. Reason: ${record.rejectionReason}`,
        record.id,
      );
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `UNIT_ADMIN_${body.decision}`,
      entityType: 'HrPtSubmission',
      entityId: record.id,
      summary: `Unit Admin marked ${record.submissionNo} as ${record.status}`,
    });
    return record;
  }

  async reviseSubmission(
    auth: AuthenticatedContext,
    id: string,
    body?: { reason?: string },
  ): Promise<HrPtSubmissionRecord> {
    const unitId = this.assertUnitActor(auth, [
      'PT_STATEMENT_GENERATE',
      'PT_STATEMENT_SUBMIT',
    ]);
    const existing = await this.findSubmission(id);
    if (!existing || existing.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    if (['PAID', 'PAYMENT_INITIATED', 'REVISED'].includes(existing.status)) {
      throw new BadRequestException(
        `Cannot revise statement ${existing.submissionNo} in status ${existing.status}`,
      );
    }

    const reasonText =
      body?.reason?.trim() || 'Recalled / revised by HR for recalculation';
    const now = new Date().toISOString();
    existing.status = 'REVISED';
    existing.updatedAt = now;
    existing.history.unshift({
      at: now,
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: 'REVISED_AND_SUPERSEDED',
      note: reasonText,
    });
    await this.saveSubmission(existing, false);

    const calc = await this.calculatePreview(auth, {
      period: existing.period,
      financialYear: existing.financialYear,
    });
    const nextRevision = existing.revisionNumber + 1;
    const revised: HrPtSubmissionRecord = {
      id: `HRSUB-${randomUUID()}`,
      submissionNo: `${existing.submissionNo.replace(/-V\d+$/, '')}-V${nextRevision}`,
      unitId: calc.unitId,
      unitName: calc.unitName,
      gidcUnitId: calc.gidcUnitId,
      estateName: calc.estateName,
      financialYear: calc.financialYear,
      period: calc.period,
      ruleVersionUsed: calc.ruleVersionUsed,
      totalEmployees: calc.totalEmployees,
      applicableEmployees: calc.applicableEmployees,
      exemptedEmployees: calc.exemptedEmployees,
      totalSalary: calc.totalSalary,
      totalPtLiability: calc.totalPtLiability,
      lateFee: calc.lateFee,
      interest: calc.interest,
      creditAdjusted: calc.creditAdjusted,
      finalPayableAmount: calc.finalPayableAmount,
      status: 'CALCULATED',
      revisionNumber: nextRevision,
      revisionReason: reasonText,
      previousSubmissionId: existing.id,
      employees: calc.employees,
      preparedByUserId: auth.user.id,
      preparedByName: auth.user.fullName,
      preparedAt: now,
      updatedAt: now,
      history: [
        {
          at: now,
          actorId: auth.user.id,
          actorName: auth.user.fullName,
          action: 'CREATED_REVISION',
          note: `Revision v${nextRevision} of ${existing.submissionNo}: ${reasonText}`,
        },
      ],
    };
    await this.saveSubmission(revised, true);
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'HR_PT_STATEMENT_REVISED',
      entityType: 'HrPtSubmission',
      entityId: revised.id,
      summary: `Revised PT statement ${existing.submissionNo} -> ${revised.submissionNo}`,
    });
    return revised;
  }

  async listSubmissions(
    auth: AuthenticatedContext,
    filters?: { period?: string; status?: HrPtSubmissionStatus },
  ): Promise<HrPtSubmissionRecord[]> {
    const unitId = this.assertUnitActor(auth, [
      'EMPLOYEES_VIEW',
      'PT_CALCULATE',
      'PT_STATEMENT_GENERATE',
      'PT_STATEMENT_SUBMIT',
      'PT_PAYMENT_VIEW',
      'ACCOUNTS_SUBMISSIONS_VIEW',
      'UNIT_REPORTS_VIEW',
    ]);
    const list = await this.listWorkflow<HrPtSubmissionRecord>(
      'HR_PT_SUBMISSION',
      this.storage.db.hrPtSubmissions,
    );
    return list
      .filter((s) => s.unitId === unitId)
      .filter((s) => !filters?.period || s.period === filters.period)
      .filter((s) => !filters?.status || s.status === filters.status)
      .sort((a, b) =>
        (b.updatedAt ?? b.preparedAt).localeCompare(a.updatedAt ?? a.preparedAt),
      );
  }

  async getSubmissionDetail(auth: AuthenticatedContext, id: string) {
    const unitId = this.assertUnitActor(auth, [
      'EMPLOYEES_VIEW',
      'PT_CALCULATE',
      'PT_STATEMENT_GENERATE',
      'PT_STATEMENT_SUBMIT',
      'PT_PAYMENT_VIEW',
      'ACCOUNTS_SUBMISSIONS_VIEW',
      'UNIT_REPORTS_VIEW',
    ]);
    const submission = await this.findSubmission(id);
    if (!submission || submission.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    const challan = submission.challanId
      ? (
          await this.listWorkflow<ChallanRecord>('CHALLAN', this.storage.db.challans)
        ).find((c) => c.id === submission.challanId)
      : undefined;
    return {
      submission,
      challan,
    };
  }

  async exportStatementCsv(
    auth: AuthenticatedContext,
    id: string,
  ): Promise<{ filename: string; csvText: string }> {
    const { submission } = await this.getSubmissionDetail(auth, id);
    const lines = [
      `Unit Name,"${submission.unitName.replace(/"/g, '""')}",GIDC Unit ID,${submission.gidcUnitId}`,
      `Estate,${submission.estateName},Assessment Month,${formatAssessmentMonth(submission.period)},Financial Year,${submission.financialYear}`,
      `Submission No,${submission.submissionNo},Status,${submission.status}`,
      '',
      'Employee Code,Employee Name,Designation,Department,Monthly Salary (INR),Applicable PT (INR),Exemption',
      ...submission.employees.map(
        (item) =>
          `"${item.empCode}","${item.name.replace(/"/g, '""')}","${item.designation ?? ''}","${item.department ?? ''}",${item.ptLiablePay},${item.computedPt},"${item.exemptionCode || 'NONE'}"`,
      ),
      '',
      `Total Employees,${submission.totalEmployees},Applicable Employees,${submission.applicableEmployees},Exempted Employees,${submission.exemptedEmployees}`,
      `Total Salary (INR),${submission.totalSalary},Total PT Liability (INR),${submission.totalPtLiability}`,
    ];
    return {
      filename: `${submission.submissionNo}_statement.csv`,
      csvText: lines.join('\n'),
    };
  }

  async exportStatementPdf(
    auth: AuthenticatedContext,
    id: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const { submission } = await this.getSubmissionDetail(auth, id);
    const buffer = await renderPdfBuffer((doc) => {
      doc
        .font('Helvetica-Bold')
        .fontSize(15)
        .text('GUJARAT INDUSTRIAL DEVELOPMENT CORPORATION (GIDC)', {
          align: 'center',
        });
      doc
        .fontSize(12)
        .text('CONSOLIDATED PROFESSIONAL TAX (PT) STATEMENT', {
          align: 'center',
        });
      doc.moveDown(0.8);

      doc.font('Helvetica').fontSize(9.5);
      doc.text(`Unit Name: ${submission.unitName}`);
      doc.text(
        `GIDC Unit ID: ${submission.gidcUnitId}    |    Estate: ${submission.estateName}`,
      );
      doc.text(
        `Assessment Month: ${formatAssessmentMonth(submission.period)} (${submission.period})    |    Financial Year: ${submission.financialYear}`,
      );
      doc.text(
        `Submission No: ${submission.submissionNo}    |    Status: ${submission.status}`,
      );
      doc.moveDown(0.7);

      doc.font('Helvetica-Bold').fontSize(9);
      doc.text(
        'Emp Code       Employee Name                         Salary (INR)     PT (INR)   Exemption',
      );
      doc
        .moveTo(42, doc.y + 2)
        .lineTo(552, doc.y + 2)
        .stroke();
      doc.moveDown(0.35);

      doc.font('Helvetica').fontSize(8.5);
      for (const item of submission.employees) {
        const line = `${item.empCode.padEnd(14).slice(0, 14)} ${item.name.padEnd(36).slice(0, 36)} ${String(item.ptLiablePay).padStart(10)} ${String(item.computedPt).padStart(11)}   ${item.exemptionCode || 'NONE'}`;
        doc.text(line);
      }

      doc.moveDown(0.6);
      doc
        .moveTo(42, doc.y)
        .lineTo(552, doc.y)
        .stroke();
      doc.moveDown(0.5);
      doc.font('Helvetica-Bold').fontSize(10);
      doc.text(
        `Summary: Total Employees: ${submission.totalEmployees} | Applicable: ${submission.applicableEmployees} | Exempted: ${submission.exemptedEmployees}`,
      );
      doc.text(
        `Total Monthly Salary: ${formatInr(submission.totalSalary)} | Total Consolidated PT Liability: ${formatInr(submission.totalPtLiability)}`,
      );
    });
    return {
      filename: `${submission.submissionNo}_statement.pdf`,
      buffer,
    };
  }

  async reviewSubmission(
    auth: AuthenticatedContext,
    id: string,
    body: { decision: 'UNDER_REVIEW' | 'APPROVE' | 'REJECT'; reason?: string },
  ): Promise<HrPtSubmissionRecord> {
    const unitId = this.assertUnitActor(auth, ['ACCOUNTS_STATEMENT_REVIEW']);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    if (!['SUBMITTED', 'UNDER_REVIEW'].includes(record.status)) {
      throw new BadRequestException(
        `Statement ${record.submissionNo} cannot be reviewed in status ${record.status}`,
      );
    }
    if (body.decision === 'REJECT' && !body.reason?.trim()) {
      throw new BadRequestException(
        'Rejection reason is required when returning a statement to HR.',
      );
    }

    const nextStatus: HrPtSubmissionStatus =
      body.decision === 'APPROVE'
        ? 'APPROVED'
        : body.decision === 'REJECT'
          ? 'REJECTED'
          : 'UNDER_REVIEW';
    const now = new Date().toISOString();
    record.status = nextStatus;
    record.reviewedByUserId = auth.user.id;
    record.reviewedByName = auth.user.fullName;
    record.reviewedAt = now;
    record.rejectionReason =
      body.decision === 'REJECT' ? body.reason?.trim() : undefined;
    record.updatedAt = now;
    record.history.unshift({
      at: now,
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: `ACCOUNTS_${body.decision}`,
      note: body.reason?.trim() || `Marked status as ${nextStatus}`,
    });
    await this.saveSubmission(record, false);

    if (body.decision === 'APPROVE') {
      await this.notifyUnit(
        unitId,
        `PT Statement Approved (${record.submissionNo})`,
        `Accounts approved PT statement ${record.submissionNo} (${formatInr(record.totalPtLiability)}) for consolidated challan & payment.`,
        record.id,
      );
    } else if (body.decision === 'REJECT') {
      await this.notifyUnit(
        unitId,
        `PT Statement Rejected (${record.submissionNo})`,
        `Accounts rejected ${record.submissionNo} for correction. Reason: ${record.rejectionReason}`,
        record.id,
      );
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `ACCOUNTS_STATEMENT_${body.decision}`,
      entityType: 'HrPtSubmission',
      entityId: record.id,
      summary: `Accounts marked ${record.submissionNo} as ${nextStatus}`,
    });
    return record;
  }

  async generateConsolidatedChallan(
    auth: AuthenticatedContext,
    id: string,
    body?: { lateFee?: number; interest?: number; adjustments?: number },
  ) {
    const unitId = this.assertUnitActor(auth, ['ACCOUNTS_CHALLAN_MANAGE']);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }
    if (
      !['APPROVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED'].includes(record.status)
    ) {
      throw new BadRequestException(
        `Statement ${record.submissionNo} must be APPROVED before generating a consolidated challan (current status: ${record.status}).`,
      );
    }

    const existingChallans = await this.listWorkflow<ChallanRecord>(
      'CHALLAN',
      this.storage.db.challans,
    );
    if (record.challanId) {
      const linked = existingChallans.find((c) => c.id === record.challanId);
      if (linked && linked.status !== 'FAILED') {
        return { submission: record, challan: linked, reusedExisting: true };
      }
    }
    const activePeriodChallan = existingChallans.find(
      (c) =>
        c.unitId === unitId &&
        c.period === record.period &&
        c.status === 'PAID',
    );
    if (activePeriodChallan) {
      throw new ConflictException(
        `Consolidated PT for ${record.period} has already been paid under challan ${activePeriodChallan.challanNo}. Duplicate payment blocked.`,
      );
    }

    const lateFee =
      body?.lateFee !== undefined
        ? Math.max(0, Number(body.lateFee))
        : record.lateFee;
    const interest =
      body?.interest !== undefined
        ? Math.max(0, Number(body.interest))
        : record.interest;
    const creditAdjusted =
      body?.adjustments !== undefined
        ? Math.max(0, Number(body.adjustments))
        : record.creditAdjusted;
    const adjustedTax = Math.max(0, record.totalPtLiability - creditAdjusted);
    if (adjustedTax + lateFee + interest <= 0) {
      throw new BadRequestException(
        'Consolidated total payable amount must be greater than zero.',
      );
    }

    const challan = await this.payments.generateChallan(auth, {
      unitId,
      period: record.period,
      taxAmount: adjustedTax,
      lateFee,
      interest,
    });

    const now = new Date().toISOString();
    record.lateFee = lateFee;
    record.interest = interest;
    record.creditAdjusted = creditAdjusted;
    record.finalPayableAmount = challan.totalAmount;
    record.challanId = challan.id;
    record.challanNo = challan.challanNo;
    record.status = 'PAYMENT_PENDING';
    record.updatedAt = now;
    record.history.unshift({
      at: now,
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: 'CONSOLIDATED_CHALLAN_GENERATED',
      note: `Generated single consolidated challan ${challan.challanNo} for ${record.totalEmployees} employees (${formatInr(challan.totalAmount)})`,
    });
    await this.saveSubmission(record, false);
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CONSOLIDATED_CHALLAN_GENERATED',
      entityType: 'HrPtSubmission',
      entityId: record.id,
      summary: `Generated consolidated challan ${challan.challanNo} for ${record.submissionNo}`,
    });
    return { submission: record, challan, reusedExisting: false };
  }

  private async issueSequentialReceiptNumber(
    unitId: string,
    gidcUnitId: string,
  ): Promise<string> {
    const all = await this.listWorkflow<HrPtSubmissionRecord>(
      'HR_PT_SUBMISSION',
      this.storage.db.hrPtSubmissions,
    );
    const paidCount = all.filter(
      (s) => s.unitId === unitId && Boolean(s.receiptNo),
    ).length;
    const year = new Date().getUTCFullYear();
    return `RCP-${gidcUnitId}-${year}-${String(paidCount + 1).padStart(4, '0')}`;
  }

  async payConsolidatedSubmission(
    auth: AuthenticatedContext,
    id: string,
    body: {
      paymentMode: NonNullable<ChallanRecord['paymentMode']>;
      simulateOutcome?: 'SUCCESS' | 'PENDING' | 'FAILED';
      idempotencyKey?: string;
    },
  ) {
    const unitId = this.assertUnitActor(auth, ['ACCOUNTS_PAYMENT_INITIATE']);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement not found in your unit');
    }

    if (
      body.idempotencyKey &&
      record.paymentIdempotencyKey === body.idempotencyKey &&
      record.status === 'PAID'
    ) {
      const challans = await this.listWorkflow<ChallanRecord>(
        'CHALLAN',
        this.storage.db.challans,
      );
      return {
        idempotentReplay: true,
        submission: record,
        challan: challans.find((c) => c.id === record.challanId),
        status: 'PAID',
      };
    }

    if (record.status === 'PAID') {
      throw new ConflictException(
        `Submission ${record.submissionNo} is already PAID (Receipt ${record.receiptNo}). Double payment blocked.`,
      );
    }

    if (!record.challanId) {
      const generated = await this.generateConsolidatedChallan(auth, id);
      record.challanId = generated.challan.id;
      record.challanNo = generated.challan.challanNo;
    }

    const result = await this.payments.payChallan(auth, record.challanId, {
      paymentMode: body.paymentMode,
      simulateOutcome: body.simulateOutcome ?? 'SUCCESS',
    });

    const now = new Date().toISOString();
    record.paymentMode = body.paymentMode;
    record.paymentTransactionId = result.challan.gatewayRef;
    record.paymentIdempotencyKey =
      body.idempotencyKey?.trim() || record.paymentIdempotencyKey || randomUUID();
    record.updatedAt = now;

    if (result.status === 'FAILED') {
      record.status = 'PAYMENT_FAILED';
      record.history.unshift({
        at: now,
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        action: 'PAYMENT_FAILED',
        note: `Transaction ${result.challan.gatewayRef} failed at gateway`,
      });
      await this.saveSubmission(record, false);
      await this.notifyUnit(
        unitId,
        `Payment Failed (${record.submissionNo})`,
        `Consolidated payment for ${record.submissionNo} (${formatInr(record.finalPayableAmount)}) failed. Please retry.`,
        record.id,
      );
      return { submission: record, challan: result.challan, status: 'FAILED' };
    }

    if (result.status === 'PENDING_BANK') {
      record.status = 'PAYMENT_INITIATED';
      record.history.unshift({
        at: now,
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        action: 'PAYMENT_INITIATED',
        note: `Transaction ${result.challan.gatewayRef} pending gateway confirmation`,
      });
      await this.saveSubmission(record, false);
      await this.notifyUnit(
        unitId,
        `Payment Initiated (${record.submissionNo})`,
        `Consolidated payment of ${formatInr(record.finalPayableAmount)} initiated (Txn ${result.challan.gatewayRef}). Awaiting verification.`,
        record.id,
      );
      return {
        submission: record,
        challan: result.challan,
        status: 'PENDING_BANK',
      };
    }

    const receiptNo = await this.issueSequentialReceiptNumber(
      unitId,
      record.gidcUnitId,
    );
    record.status = 'PAID';
    record.receiptNo = receiptNo;
    record.paidAt = result.challan.paidAt ?? now;
    record.paidByUserId = auth.user.id;
    record.paidByName = auth.user.fullName;
    record.history.unshift({
      at: now,
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: 'PAYMENT_VERIFIED_AND_PAID',
      note: `Consolidated PT paid via ${body.paymentMode}. Txn: ${result.challan.gatewayRef}, Receipt: ${receiptNo}`,
    });
    await this.saveSubmission(record, false);
    await this.notifyUnit(
      unitId,
      `Payment Successful (${record.submissionNo})`,
      `Consolidated PT payment of ${formatInr(record.finalPayableAmount)} for ${formatAssessmentMonth(record.period)} succeeded.`,
      record.id,
    );
    await this.notifyUnit(
      unitId,
      `Payment Receipt Generated (${receiptNo})`,
      `Official consolidated receipt ${receiptNo} for ${formatAssessmentMonth(record.period)} is ready to view & print.`,
      record.id,
    );
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CONSOLIDATED_PT_PAID',
      entityType: 'HrPtSubmission',
      entityId: record.id,
      summary: `Consolidated PT payment verified for ${record.submissionNo} (${formatInr(record.finalPayableAmount)}), Receipt ${receiptNo}`,
    });
    return { submission: record, challan: result.challan, status: 'PAID' };
  }

  async verifyPendingPayment(
    auth: AuthenticatedContext,
    id: string,
    body?: { simulateOutcome?: 'SUCCESS' | 'FAILED' },
  ) {
    return this.payConsolidatedSubmission(auth, id, {
      paymentMode: 'GRAS_TREASURY',
      simulateOutcome: body?.simulateOutcome ?? 'SUCCESS',
    });
  }

  async getConsolidatedReceiptData(auth: AuthenticatedContext, id: string) {
    const unitId = this.assertUnitActor(auth, [
      'ACCOUNTS_RECEIPT_DOWNLOAD',
      'PT_PAYMENT_VIEW',
      'UNIT_REPORTS_VIEW',
    ]);
    const record = await this.findSubmission(id);
    if (!record || record.unitId !== unitId) {
      throw new NotFoundException('PT statement receipt not found in your unit');
    }
    if (record.status !== 'PAID' || !record.receiptNo) {
      throw new BadRequestException(
        'Consolidated payment receipt is only available after payment is verified.',
      );
    }
    const unit = await this.getUnitMaster(unitId).catch(() => undefined);
    return {
      receiptNumber: record.receiptNo,
      unitName: record.unitName,
      gidcUnitId: record.gidcUnitId,
      estateName: record.estateName,
      unitAddress: unit?.address || record.estateName,
      challanNumber: record.challanNo ?? '-',
      submissionNo: record.submissionNo,
      paymentTransactionId: record.paymentTransactionId ?? '-',
      assessmentMonth: formatAssessmentMonth(record.period),
      period: record.period,
      financialYear: record.financialYear,
      paymentDate: record.paidAt ?? record.updatedAt ?? record.preparedAt,
      paymentMode: record.paymentMode ?? 'GRAS_TREASURY',
      totalEmployees: record.totalEmployees,
      applicableEmployees: record.applicableEmployees,
      totalPtAmount: record.totalPtLiability,
      lateFee: record.lateFee,
      interest: record.interest,
      adjustments: record.creditAdjusted,
      totalAmountPaid: record.finalPayableAmount,
      paymentStatus: record.status,
      paidBy: record.paidByName ?? '-',
    };
  }

  async getPtHistory(
    auth: AuthenticatedContext,
    filters?: {
      financialYear?: string;
      period?: string;
      paymentStatus?: string;
      submissionStatus?: string;
      minEmployees?: number;
    },
  ) {
    const unitId = this.assertUnitActor(auth, [
      'EMPLOYEES_VIEW',
      'PT_CALCULATE',
      'PT_STATEMENT_GENERATE',
      'PT_STATEMENT_SUBMIT',
      'PT_PAYMENT_VIEW',
      'ACCOUNTS_SUBMISSIONS_VIEW',
      'ACCOUNTS_PAYMENT_HISTORY',
      'UNIT_REPORTS_VIEW',
    ]);
    const [unit, allSubmissions, allChallans] = await Promise.all([
      this.getUnitMaster(unitId),
      this.listWorkflow<HrPtSubmissionRecord>(
        'HR_PT_SUBMISSION',
        this.storage.db.hrPtSubmissions,
      ),
      this.listWorkflow<ChallanRecord>('CHALLAN', this.storage.db.challans),
    ]);

    const fy = filters?.financialYear?.trim() || '2026-27';
    const [fyStartStr] = fy.split('-');
    const fyStart = Number(fyStartStr) || 2026;
    const freq = unit.filingFrequency ?? 'MONTHLY';
    const periodMonths: string[] =
      freq === 'ANNUAL'
        ? [`${fyStart + 1}-03`]
        : freq === 'HALF_YEARLY'
          ? [`${fyStart}-09`, `${fyStart + 1}-03`]
          : freq === 'QUARTERLY'
            ? [`${fyStart}-06`, `${fyStart}-09`, `${fyStart}-12`, `${fyStart + 1}-03`]
            : [
                `${fyStart}-04`,
                `${fyStart}-05`,
                `${fyStart}-06`,
                `${fyStart}-07`,
                `${fyStart}-08`,
                `${fyStart}-09`,
                `${fyStart}-10`,
                `${fyStart}-11`,
                `${fyStart}-12`,
                `${fyStart + 1}-01`,
                `${fyStart + 1}-02`,
                `${fyStart + 1}-03`,
              ];

    const unitSubmissions = allSubmissions.filter((s) => s.unitId === unitId);
    const challanById = new Map(allChallans.map((c) => [c.id, c]));

    const rows = periodMonths.map((period) => {
      const versions = unitSubmissions
        .filter((s) => s.period === period)
        .sort((a, b) => b.revisionNumber - a.revisionNumber);
      const current =
        versions.find((v) => v.status === 'PAID') ??
        versions.find((v) => v.status !== 'REVISED') ??
        versions[0];
      const challan = current?.challanId
        ? challanById.get(current.challanId)
        : undefined;
      return {
        period,
        assessmentMonth: formatAssessmentMonth(period),
        financialYear: fy,
        submissionId: current?.id,
        submissionNo: current?.submissionNo,
        versionCount: versions.length,
        versions: versions.map((v) => ({
          id: v.id,
          submissionNo: v.submissionNo,
          revisionNumber: v.revisionNumber,
          status: v.status,
          totalPtLiability: v.totalPtLiability,
          finalPayableAmount: v.finalPayableAmount,
          revisionReason: v.revisionReason,
          previousSubmissionId: v.previousSubmissionId,
          preparedAt: v.preparedAt,
        })),
        totalEmployees: current?.totalEmployees ?? 0,
        applicableEmployees: current?.applicableEmployees ?? 0,
        totalPtLiability: current?.totalPtLiability ?? 0,
        finalPayableAmount: current?.finalPayableAmount ?? 0,
        submittedAt: current?.submittedAt,
        submissionStatus: current?.status ?? 'NOT_CALCULATED',
        paymentStatus:
          current?.status === 'PAID'
            ? 'PAID'
            : challan?.status ?? (current ? 'PENDING' : 'NOT_APPLICABLE'),
        paymentDate: current?.paidAt,
        challanNo: current?.challanNo ?? challan?.challanNo,
        transactionId: current?.paymentTransactionId ?? challan?.gatewayRef,
        receiptNo: current?.receiptNo,
        receiptAvailable: Boolean(current?.status === 'PAID' && current?.receiptNo),
      };
    });

    return {
      financialYear: fy,
      filingFrequency: freq,
      requireUnitAdminApproval: Boolean(unit.requireUnitAdminApproval),
      rows: rows
        .filter((r) => !filters?.period || r.period === filters.period)
        .filter(
          (r) =>
            !filters?.submissionStatus ||
            filters.submissionStatus === 'ALL' ||
            r.submissionStatus === filters.submissionStatus,
        )
        .filter(
          (r) =>
            !filters?.paymentStatus ||
            filters.paymentStatus === 'ALL' ||
            r.paymentStatus === filters.paymentStatus,
        )
        .filter(
          (r) =>
            filters?.minEmployees === undefined ||
            r.totalEmployees >= filters.minEmployees,
        ),
    };
  }

  async generateConsolidatedReceiptPdf(
    auth: AuthenticatedContext,
    id: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const receipt = await this.getConsolidatedReceiptData(auth, id);
    const buffer = await renderPdfBuffer(
      (doc) => {
        const fonts = registerReceiptFonts(doc);
        const left = 36;
        const right = doc.page.width - 36;
        const width = right - left;
        const dateShort = formatReceiptDateDDMMYYYY(receipt.paymentDate);
        const particulars = `${formatPeriodMonthYearUpper(receipt.period)} ${receipt.unitName.toUpperCase()} PROFESSIONAL TAX RECEIVE`;
        const auditLine = `Challan: ${receipt.challanNumber} | Employees: ${receipt.totalEmployees} (${receipt.applicableEmployees} liable) | Ref: ${receipt.submissionNo}`;

        // Outer subtle receipt border
        doc
          .rect(left - 10, 22, width + 20, doc.page.height - 44)
          .lineWidth(0.6)
          .strokeColor('#cbd5e1')
          .stroke();

        // Top header matching Form-4 Gujarati layout
        doc
          .fillColor('#0f172a')
          .font(fonts.bold)
          .fontSize(12)
          .text(
            `${receipt.estateName.toUpperCase()} · ${receipt.gidcUnitId}`,
            left,
            32,
            { width: width - 48, align: 'center' },
          );
        doc
          .font(fonts.regular)
          .fontSize(8.5)
          .fillColor('#334155')
          .text(fonts.hasGujarati ? 'અન્ય' : 'OTHER', right - 44, 34, {
            width: 44,
            align: 'right',
          });

        doc
          .font(fonts.bold)
          .fontSize(10.5)
          .fillColor('#0f172a')
          .text(fonts.hasGujarati ? 'પહોંચ' : 'OFFICIAL RECEIPT', left, 54);
        doc
          .font(fonts.regular)
          .fontSize(8)
          .fillColor('#334155')
          .text(
            fonts.hasGujarati
              ? '(પંચાયત હિસાબનો નમુનો ક્રમાંક-૪)(તબદિલ ન કરી શકાય તેવી અસલ પહોંચ જુઓ નિયમ-૫)'
              : '(Panchayat Account Form No. 4 — Non-Transferable Original Receipt, Rule 5)',
            left,
            68,
            { width: width - 125 },
          );

        // Party details block (left) + circular blue official stamp (right)
        let y = 92;
        doc.font(fonts.regular).fontSize(9).fillColor('#334155');
        doc.text(fonts.hasGujarati ? 'શ્રી' : 'Shree', left, y, { width: 58 });
        doc
          .font(fonts.bold)
          .fillColor('#0f172a')
          .text(`:   ${receipt.unitName.toUpperCase()}`, left + 60, y, {
            width: width - 190,
          });

        y += 18;
        doc.font(fonts.regular).fillColor('#334155');
        doc.text(fonts.hasGujarati ? 'ખાતું' : 'Account', left, y, { width: 58 });
        doc
          .fillColor('#0f172a')
          .text(
            fonts.hasGujarati ? ':   વ્યવસાય વેરો' : ':   Professional Tax',
            left + 60,
            y,
            { width: width - 190 },
          );

        y += 18;
        doc.fillColor('#334155');
        doc.text(fonts.hasGujarati ? 'સરનામું' : 'Address', left, y, { width: 58 });
        doc
          .font(fonts.bold)
          .fillColor('#0f172a')
          .text(`:   ${receipt.unitAddress.toUpperCase()}`, left + 60, y, {
            width: width - 190,
          });

        // Official circular blue seal on top-right
        const sealX = right - 64;
        const sealY = 104;
        doc.save();
        doc
          .circle(sealX, sealY, 38)
          .lineWidth(1.4)
          .strokeColor('#1e40af')
          .stroke();
        doc
          .circle(sealX, sealY, 34)
          .lineWidth(0.5)
          .strokeColor('#1e40af')
          .stroke();
        doc
          .fillColor('#1e40af')
          .font(fonts.bold)
          .fontSize(6.8)
          .text(
            fonts.hasGujarati ? 'GIDC ગુજરાત' : 'GUJARAT GIDC',
            sealX - 30,
            sealY - 19,
            { width: 60, align: 'center' },
          )
          .text(
            fonts.hasGujarati ? 'વ્યવસાય વેરો' : 'PROFESSIONAL TAX',
            sealX - 30,
            sealY - 6,
            { width: 60, align: 'center' },
          )
          .fontSize(6)
          .text('VERIFIED PAID', sealX - 30, sealY + 7, {
            width: 60,
            align: 'center',
          });
        doc.restore();

        // Divider above 4-column table
        y += 28;
        doc
          .moveTo(left, y)
          .lineTo(right, y)
          .lineWidth(0.8)
          .strokeColor('#94a3b8')
          .stroke();

        // 4-Column Form-4 Receipt Table
        const col1 = left;
        const col2 = left + 125;
        const col3 = left + 210;
        const col4 = right - 75;
        y += 8;
        doc.font(fonts.bold).fontSize(9).fillColor('#0f172a');
        doc
          .text(fonts.hasGujarati ? 'પહોંચ નં.' : 'Receipt No.', col1, y, {
            width: 120,
          })
          .text(fonts.hasGujarati ? 'પહોંચ તારીખ' : 'Receipt Date', col2, y, {
            width: 80,
          })
          .text(fonts.hasGujarati ? 'વિગત' : 'Particulars', col3, y, {
            width: col4 - col3 - 10,
            align: 'center',
          })
          .text(fonts.hasGujarati ? 'રકમ' : 'Amount', col4, y, {
            width: 75,
            align: 'right',
          });

        y += 20;
        doc
          .font(fonts.bold)
          .fontSize(8.8)
          .fillColor('#0f172a')
          .text(receipt.receiptNumber, col1, y, { width: 120 })
          .font(fonts.regular)
          .text(dateShort, col2, y, { width: 80 })
          .text(particulars, col3, y, {
            width: col4 - col3 - 10,
            align: 'center',
          })
          .font(fonts.bold)
          .text(String(receipt.totalAmountPaid), col4, y, {
            width: 75,
            align: 'right',
          });

        doc
          .font(fonts.regular)
          .fontSize(7)
          .fillColor('#475569')
          .text(auditLine, col3, y + 26, {
            width: col4 - col3 - 10,
            align: 'center',
          });

        // Bottom horizontal divider
        y += 58;
        doc
          .moveTo(left, y)
          .lineTo(right, y)
          .lineWidth(0.8)
          .strokeColor('#94a3b8')
          .stroke();

        // Footer: Words, Cheque/Bank/Txn info, and Right-hand Signatory
        y += 12;
        doc.font(fonts.regular).fontSize(8.5).fillColor('#0f172a');
        doc.text(
          `${fonts.hasGujarati ? 'કુલ રૂપિયા શબ્દોમાં' : 'Total in Words'}   :   ${amountInEnglishWords(receipt.totalAmountPaid)}`,
          left,
          y,
          { width: width - 165 },
        );

        y += 20;
        doc.fontSize(8).fillColor('#334155');
        doc.text(
          fonts.hasGujarati
            ? 'ચેકથી મળેલ નાણાં વસુલાત ને આધીન છે'
            : 'Subject to realisation of online/bank instrument',
          left,
          y,
          { width: 185 },
        );
        doc.text(
          `${fonts.hasGujarati ? 'બેંકનું નામ/ શાખા' : 'Mode / Bank'}  :  ${receipt.paymentMode}`,
          left + 195,
          y,
          { width: width - 360 },
        );
        doc.text(
          `${fonts.hasGujarati ? 'ચેક નંબર/ તારીખ' : 'Txn ID / Date'}  :  ${receipt.paymentTransactionId} / ${dateShort}`,
          left + 195,
          y + 15,
          { width: width - 360 },
        );

        // Authorized signature block bottom-right
        doc
          .font('Helvetica-Oblique')
          .fontSize(11)
          .fillColor('#1e3a8a')
          .text(receipt.paidBy || 'Authorised Officer', right - 155, y - 6, {
            width: 155,
            align: 'center',
          });
        doc
          .font(fonts.bold)
          .fontSize(8.5)
          .fillColor('#0f172a')
          .text(
            fonts.hasGujarati
              ? 'તલાટી-સહમંત્રી / અધિકૃત અધિકારી'
              : 'Authorised Signatory',
            right - 165,
            y + 12,
            { width: 165, align: 'center' },
          )
          .font(fonts.regular)
          .fontSize(8)
          .text(`${receipt.estateName} · GIDC`, right - 165, y + 25, {
            width: 165,
            align: 'center',
          });
      },
      { size: 'A5', layout: 'landscape', margin: 28 },
    );
    return {
      filename: `${receipt.receiptNumber}_receipt.pdf`,
      buffer,
    };
  }
}
