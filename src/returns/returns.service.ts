import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { assertMakerChecker, maskPan } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  ChallanRecord,
  PtReturnRecord,
  ReturnValidationIssue,
  ScrutinyCase,
} from '../common/types.js';
import { EngineService } from '../engine/engine.service.js';
import { EmployeePersistenceService } from '../employees/employee-persistence.service.js';
import { UnitLedgerPersistenceService } from '../database/unit-ledger-persistence.service.js';
import {
  WorkflowPersistenceService,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { RegistrationPersistenceService } from '../registrations/registration-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';
import { requireSimulationEnabled } from '../common/runtime-config.js';
import type { CertificateRecord } from '../common/types.js';

@Injectable()
export class ReturnsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly engine: EngineService,
    @Optional()
    private readonly employeePersistence?: EmployeePersistenceService,
    @Optional()
    private readonly ledgerPersistence?: UnitLedgerPersistenceService,
    @Optional()
    private readonly workflowPersistence?: WorkflowPersistenceService,
    @Optional()
    private readonly masterPersistence?: GidcMasterPersistenceService,
    @Optional()
    private readonly registrationPersistence?: RegistrationPersistenceService,
  ) {
    assertProductionDependencies('ReturnsService', {
      employeePersistence,
      ledgerPersistence,
      workflowPersistence,
      masterPersistence,
      registrationPersistence,
    });
  }

  private listWorkflow<T extends WorkflowRecord>(
    entityType: 'PT_RETURN' | 'DEFAULTER',
    fallback: T[],
  ): Promise<T[]> {
    return this.workflowPersistence
      ? this.workflowPersistence.list<T>(entityType)
      : Promise.resolve(fallback);
  }

  private async findWorkflow<T extends WorkflowRecord>(
    entityType: 'PT_RETURN' | 'DEFAULTER',
    id: string,
    fallback: T[],
  ): Promise<T | undefined> {
    if (this.workflowPersistence) {
      try {
        return await this.workflowPersistence.find<T>(entityType, id);
      } catch (error) {
        if (error instanceof NotFoundException) return undefined;
        throw error;
      }
    }
    return fallback.find((item) => item.id === id);
  }

  private assertUnitAccess(auth: AuthenticatedContext, unitId: string) {
    if (auth.effectiveRole === 'UNIT' && auth.user.unitId !== unitId) {
      throw new ForbiddenException('Units can only access their own returns');
    }
    if (
      auth.effectiveRole === 'ASSOCIATE' &&
      !auth.authorisedUnitIds.includes(unitId)
    ) {
      throw new ForbiddenException('Associate is not authorised for this unit');
    }
  }

  async listReturns(
    auth: AuthenticatedContext,
    unitIdFilter?: string,
  ): Promise<PtReturnRecord[]> {
    let list = await this.listWorkflow<PtReturnRecord>(
      'PT_RETURN',
      this.storage.db.returns,
    );
    if (auth.effectiveRole === 'UNIT') {
      list = list.filter((r) => r.unitId === auth.user.unitId);
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      list = list.filter((r) => auth.authorisedUnitIds.includes(r.unitId));
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      list = list.filter((r) => r.jurisdictionId === auth.user.jurisdictionId);
    }

    if (unitIdFilter) {
      list = list.filter((r) => r.unitId === unitIdFilter);
    }

    return list.map((r) => ({
      ...r,
      employeeBreakdown: r.employeeBreakdown.map((eb) => ({
        ...eb,
        pan: maskPan(eb.pan, auth.effectiveRole),
      })),
    }));
  }

  async getFilingCalendar(auth: AuthenticatedContext, unitIdParam?: string) {
    const unitId = unitIdParam ?? auth.user.unitId ?? auth.authorisedUnitIds[0];
    if (!unitId) return [];
    this.assertUnitAccess(auth, unitId);

    const rule = await this.engine.selectRuleVersion('2026-12');
    const monthlyDue =
      rule.dueDates.find((d) => d.returnType === 'MONTHLY')?.dueDayOfMonth ??
      15;
    const periods = [
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
    ];

    const [returns, defaulters] = await Promise.all([
      this.listWorkflow<PtReturnRecord>('PT_RETURN', this.storage.db.returns),
      this.listWorkflow('DEFAULTER', this.storage.db.defaulters),
    ]);
    return periods.map((period) => {
      const [y, m] = period.split('-').map(Number);
      const nextMonth = m === 12 ? 1 : m + 1;
      const nextYear = m === 12 ? y + 1 : y;
      const dueDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(monthlyDue).padStart(2, '0')}`;

      const ret = returns.find(
        (r) =>
          r.unitId === unitId &&
          r.period === period &&
          r.returnType !== 'REVISED',
      );
      const defaulter = defaulters.find(
        (d) =>
          d.unitId === unitId && d.period === period && d.status !== 'RESOLVED',
      );

      let calendarStatus: string = 'UPCOMING';
      if (ret) {
        calendarStatus = ret.status;
      } else if (defaulter) {
        calendarStatus = 'OVERDUE';
      } else if (period < '2026-11') {
        calendarStatus = 'DUE';
      }

      return {
        period,
        dueDate,
        status: calendarStatus,
        returnId: ret?.id,
        acknowledgementNo: ret?.acknowledgementNo,
        netPayable: ret?.netPayable ?? 0,
      };
    });
  }

  async prepareReturn(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      period: string;
      returnType: PtReturnRecord['returnType'];
      originalReturnId?: string;
      filingDate?: string;
      submitForSignatory?: boolean;
    },
  ): Promise<PtReturnRecord> {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    this.assertUnitAccess(auth, unitId);

    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    if (body.returnType !== 'REVISED') {
      const returns = await this.listWorkflow<PtReturnRecord>(
        'PT_RETURN',
        this.storage.db.returns,
      );
      const existingFiled = returns.find(
        (r) =>
          r.unitId === unitId && r.period === body.period && r.periodLocked,
      );
      if (existingFiled) {
        throw new BadRequestException(
          `Return for ${body.period} is already filed (${existingFiled.acknowledgementNo}). Prepare a REVISED return instead.`,
        );
      }
    }

    if (!this.employeePersistence) {
      throw new Error(
        'PostgreSQL employee payroll persistence is unavailable.',
      );
    }
    const [allEmployees, monthlyOverrides] =
      body.returnType === 'NIL'
        ? [[], []]
        : await Promise.all([
            this.employeePersistence.listEmployees([unitId]),
            this.employeePersistence.getMonthlyPays(unitId, body.period),
          ]);
    const activeEmployees = allEmployees.filter(
      (employee) => employee.status === 'ACTIVE',
    );

    const overrideMap = new Map(monthlyOverrides.map((m) => [m.employeeId, m]));

    const creditBf = this.ledgerPersistence
      ? await this.ledgerPersistence.getCreditBalance(unitId)
      : (this.storage.db.unitLedgers.find((l) => l.unitId === unitId)
          ?.creditBalance ?? 0);

    const calc = await this.engine.calculateUnitReturn({
      period: body.period,
      creditBroughtForward: creditBf,
      filingDate: body.filingDate ?? new Date().toISOString().slice(0, 10),
      employees: activeEmployees.map((emp) => {
        const ov = overrideMap.get(emp.id);
        return {
          employeeId: emp.id,
          empCode: emp.empCode,
          name: emp.name,
          gender: emp.gender,
          payHeads: emp.payHeads,
          arrears: ov?.arrears ?? 0,
          lopDays: ov?.lopDays ?? 0,
          joiningDate: emp.joiningDate,
          leavingDate: emp.leavingDate,
          exemptionCode: ov?.exemptionCode ?? emp.exemptionCategory,
          exemptionDocRef: ov?.exemptionDocRef ?? emp.exemptionDocRef,
        };
      }),
    });

    // RT-03: Validation checks
    const validationIssues: ReturnValidationIssue[] = [];
    const riskFlags: string[] = [];
    const rule = await this.engine.selectRuleVersion(body.period);

    if (body.returnType !== 'NIL' && activeEmployees.length === 0) {
      validationIssues.push({
        code: 'MISSING_EMPLOYEES',
        severity: 'ERROR',
        messageEn:
          'No active employees found for this unit; file a NIL return or add employees.',
        messageGu:
          'આ એકમ માટે કોઈ સક્રિય કર્મચારી મળ્યા નથી; NIL રિટર્ન ફાઇલ કરો અથવા કર્મચારીઓ ઉમેરો.',
      });
    }

    const headcountRule = rule.riskRules.find(
      (r) => r.code === 'HEADCOUNT_DROP' && r.enabled,
    );
    const thresholdPct = headcountRule?.thresholdPercent ?? 25;
    if (unit.registeredHeadcount > 0) {
      const dropPct =
        ((unit.registeredHeadcount - activeEmployees.length) /
          unit.registeredHeadcount) *
        100;
      if (dropPct > thresholdPct) {
        riskFlags.push('HEADCOUNT_DROP');
        validationIssues.push({
          code: 'HEADCOUNT_VARIANCE',
          severity: 'WARNING',
          messageEn: `Employee count (${activeEmployees.length}) is ${Math.round(
            dropPct,
          )}% below registered headcount (${unit.registeredHeadcount}).`,
          messageGu: `કર્મચારી સંખ્યા (${activeEmployees.length}) નોંધાયેલ સંખ્યા (${unit.registeredHeadcount}) કરતાં ${Math.round(
            dropPct,
          )}% ઓછી છે.`,
        });
      }
    }

    if (body.returnType === 'NIL') {
      const returns = await this.listWorkflow<PtReturnRecord>(
        'PT_RETURN',
        this.storage.db.returns,
      );
      const priorNils = returns.filter(
        (r) => r.unitId === unitId && r.returnType === 'NIL',
      ).length;
      if (priorNils >= 2) {
        riskFlags.push('REPEATED_NIL');
        validationIssues.push({
          code: 'REPEATED_NIL',
          severity: 'WARNING',
          messageEn:
            '3+ Nil returns detected; filing will be routed for officer scrutiny check.',
          messageGu: '૩+ શૂન્ય રિટર્ન મળ્યા છે; અધિકારી ચકાસણી માટે મોકલવામાં આવશે.',
        });
      }
    }

    let differenceAmount: number | undefined;
    if (body.returnType === 'REVISED') {
      const returns = await this.listWorkflow<PtReturnRecord>(
        'PT_RETURN',
        this.storage.db.returns,
      );
      const orig =
        returns.find((r) => r.id === body.originalReturnId) ??
        returns.find(
          (r) =>
            r.unitId === unitId && r.period === body.period && r.periodLocked,
        );
      if (!orig) {
        throw new BadRequestException(
          'Original filed return not found for revision',
        );
      }
      differenceAmount = calc.netPayable - orig.netPayable;
    }

    const empMap = new Map(activeEmployees.map((e) => [e.id, e]));
    const ovMap = overrideMap;

    const record: PtReturnRecord = {
      id: `RET-${unit.gidcUnitId}-${body.period}-${randomUUID()}`,
      unitId: unit.id,
      unitName: unit.name,
      jurisdictionId: unit.jurisdictionId,
      period: body.period,
      returnType: body.returnType,
      originalReturnId: body.originalReturnId,
      employeeCount: calc.employeeCount,
      exemptCount: calc.exemptCount,
      employeeBreakdown: calc.employees.map((er) => {
        const emp = er.employeeId ? empMap.get(er.employeeId) : undefined;
        const ov = er.employeeId ? ovMap.get(er.employeeId) : undefined;
        return {
          employeeId: er.employeeId ?? '',
          empCode: er.empCode ?? '',
          name: er.name,
          pan: emp?.pan ?? '',
          ptLiablePay: er.ptLiablePay,
          lopDays: ov?.lopDays ?? 0,
          arrears: ov?.arrears ?? 0,
          exemptionCode: ov?.exemptionCode ?? emp?.exemptionCategory ?? 'NONE',
          computedPt: er.computedPt,
          trace: er.trace,
        };
      }),
      grossPtTax: calc.grossPtTax,
      creditBroughtForward: calc.creditUsed,
      lateFee: calc.lateFee,
      interest: calc.interest,
      netPayable: calc.netPayable,
      differenceAmount,
      ruleVersionUsed: calc.ruleVersionId,
      validationIssues,
      riskFlags,
      status: body.submitForSignatory ? 'PENDING_SIGNATORY' : 'DRAFT',
      periodLocked: false,
      preparedBy: auth.user.id,
      preparedAt: new Date().toISOString(),
    };

    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('PT_RETURN', record);
    } else {
      this.storage.db.returns.unshift(record);
      this.storage.save();
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'RETURN_PREPARED',
      entityType: 'PtReturn',
      entityId: record.id,
      summary: `Prepared ${record.returnType} return for ${unit.gidcUnitId} (${record.period}), Net Payable ₹${record.netPayable}`,
    });

    return record;
  }

  async submitDraftForSignatory(auth: AuthenticatedContext, id: string) {
    const ret = await this.findWorkflow(
      'PT_RETURN',
      id,
      this.storage.db.returns,
    );
    if (!ret) throw new NotFoundException('Return not found');
    this.assertUnitAccess(auth, ret.unitId);
    if (ret.status !== 'DRAFT') {
      throw new BadRequestException(
        'Only DRAFT returns can be submitted for signatory approval',
      );
    }
    const blocking = ret.validationIssues.filter((v) => v.severity === 'ERROR');
    if (blocking.length > 0) {
      throw new BadRequestException(
        `Blocking validation errors: ${blocking.map((b) => b.messageEn).join('; ')}`,
      );
    }
    ret.status = 'PENDING_SIGNATORY';
    if (this.workflowPersistence) {
      await this.workflowPersistence.save('PT_RETURN', ret);
    } else {
      this.storage.save();
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'RETURN_SUBMITTED_FOR_SIGNATORY',
      entityType: 'PtReturn',
      entityId: ret.id,
      summary: `Submitted ${ret.returnType} return for ${ret.unitId} (${ret.period}) to the authorised signatory`,
    });
    return ret;
  }

  /**
   * RT-05, RT-06, RT-07 & Section 7 Process Flow:
   * Signatory approves and e-signs -> locks period -> issues ACK + QR -> creates Challan -> runs Risk Engine
   */
  async signAndFileReturn(
    auth: AuthenticatedContext,
    id: string,
    body: { eSignMethod: 'AADHAAR_ESIGN' | 'DSC'; eSignOtpOrPin: string },
  ) {
    requireSimulationEnabled('e-sign');
    const ret = await this.findWorkflow(
      'PT_RETURN',
      id,
      this.storage.db.returns,
    );
    if (!ret) throw new NotFoundException('Return not found');
    this.assertUnitAccess(auth, ret.unitId);

    if (auth.effectiveRole !== 'UNIT') {
      throw new ForbiddenException(
        'Only Unit Authorised Signatory may e-sign and file statutory returns',
      );
    }
    if (
      auth.user.subRole === 'PAYROLL_HR' ||
      auth.user.subRole === 'ACCOUNTS'
    ) {
      throw new ForbiddenException(
        'Payroll/Accounts sub-users cannot e-sign statutory filings',
      );
    }

    // Maker-checker separation of duties
    try {
      assertMakerChecker(
        ret.preparedBy,
        auth.user.id,
        `PT Return ${ret.period}`,
      );
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Maker-checker violation',
      );
    }

    const blocking = ret.validationIssues.filter((v) => v.severity === 'ERROR');
    if (blocking.length > 0) {
      throw new BadRequestException(
        `Cannot file return with blocking errors: ${blocking[0].messageEn}`,
      );
    }

    if (!body.eSignOtpOrPin || body.eSignOtpOrPin.trim().length < 4) {
      throw new BadRequestException(
        'Valid e-Sign PIN / Aadhaar OTP is required',
      );
    }
    if (ret.periodLocked || ret.status !== 'PENDING_SIGNATORY') {
      throw new BadRequestException(
        'Only an unsigned return pending signatory approval can be filed.',
      );
    }

    if (this.ledgerPersistence && ret.creditBroughtForward > 0) {
      await this.ledgerPersistence.postEntry({
        unitId: ret.unitId,
        amount: ret.creditBroughtForward,
        entryType: 'DEBIT',
        referenceType: 'RETURN_CREDIT',
        referenceId: ret.id,
        description: `PT credit applied to return ${ret.acknowledgementNo ?? ret.period}`,
        createdBy: auth.user.id,
      });
    }

    const [returns, challans, defaulters, jurisdictions, scrutinyCases] =
      await Promise.all([
        this.listWorkflow<PtReturnRecord>('PT_RETURN', this.storage.db.returns),
        this.workflowPersistence
          ? this.workflowPersistence.list<ChallanRecord>('CHALLAN')
          : Promise.resolve(this.storage.db.challans),
        this.listWorkflow('DEFAULTER', this.storage.db.defaulters),
        this.masterPersistence
          ? this.masterPersistence.listJurisdictions()
          : Promise.resolve(this.storage.db.jurisdictions),
        this.workflowPersistence
          ? this.workflowPersistence.list<ScrutinyCase>('SCRUTINY_CASE')
          : Promise.resolve(this.storage.db.scrutinyCases),
      ]);
    const ackNo = `ACK-${ret.period.replace('-', '')}-${String(
      returns.length + 100,
    ).padStart(4, '0')}`;
    const qrToken = `QR-${ackNo}`;
    const signedAt = new Date().toISOString();

    ret.acknowledgementNo = ackNo;
    ret.signedBy = auth.user.id;
    ret.signedAt = signedAt;
    ret.eSignRef = `SIMULATED-${body.eSignMethod}-${randomUUID()}`;
    ret.simulationStatus = 'SIMULATED';
    ret.qrToken = qrToken;
    ret.periodLocked = true;

    // Deduct credit used from unit ledger
    if (!this.ledgerPersistence) {
      const ledger = this.storage.db.unitLedgers.find(
        (l) => l.unitId === ret.unitId,
      );
      if (ledger && ret.creditBroughtForward > 0) {
        ledger.creditBalance = Math.max(
          0,
          ledger.creditBalance - ret.creditBroughtForward,
        );
      }
    }

    // Determine payable amount (difference challan for REVISED)
    const challanTaxDue =
      ret.returnType === 'REVISED'
        ? Math.max(0, ret.differenceAmount ?? 0)
        : ret.netPayable;

    let generatedChallan: ChallanRecord | undefined;
    if (challanTaxDue > 0) {
      ret.status = 'FILED_UNPAID';
      const challanNo = `CHL-${ret.period.replace('-', '')}-${String(
        challans.length + 101,
      ).padStart(4, '0')}`;
      generatedChallan = {
        id: `CHL-${randomUUID()}`,
        challanNo,
        unitId: ret.unitId,
        unitName: ret.unitName,
        returnId: ret.id,
        period: ret.period,
        challanHeadCode: '0028-00-107-01',
        taxAmount: Math.max(0, challanTaxDue - ret.lateFee - ret.interest),
        lateFee: ret.lateFee,
        interest: ret.interest,
        penalty: 0,
        creditAdjusted: ret.creditBroughtForward,
        totalAmount: challanTaxDue,
        validUntil: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10),
        status: 'CREATED',
        reconciled: false,
        createdBy: auth.user.id,
        createdAt: signedAt,
      };
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('CHALLAN', generatedChallan);
      } else {
        this.storage.db.challans.unshift(generatedChallan);
      }
    } else {
      ret.status = 'CLOSED';
    }

    // Issue QR Acknowledgement Certificate
    const ackCertificate: CertificateRecord = {
      id: `CERT-ACK-${randomUUID()}`,
      certificateNo: ackNo,
      type: 'ACKNOWLEDGEMENT' as const,
      unitId: ret.unitId,
      unitName: ret.unitName,
      applicationOrRefNo: ret.id,
      issuedAt: signedAt,
      status: 'VALID' as const,
      simulationStatus: 'SIMULATED',
      qrToken,
      payloadSummary: `SIMULATED — NOT A LEGAL SIGNATURE | ${ret.returnType} Return ${ret.period} | Payable ₹${challanTaxDue} | Signed by ${auth.user.fullName}`,
    };
    if (this.workflowPersistence) {
      if (this.registrationPersistence) {
        await this.registrationPersistence.saveCertificate(ackCertificate);
      } else {
        this.storage.db.certificates.unshift(ackCertificate);
      }
    } else {
      this.storage.db.certificates.unshift(ackCertificate);
    }

    // Resolve non-filer defaulter entry if any
    for (const d of defaulters) {
      if (
        d.unitId === ret.unitId &&
        d.period === ret.period &&
        d.defaultType === 'NON_FILER'
      ) {
        d.status = 'RESOLVED';
        if (this.workflowPersistence) {
          await this.workflowPersistence.save('DEFAULTER', d);
        }
      }
    }

    // Section 7 Process Flow: Only flagged returns reach PT Officer for scrutiny
    let createdScrutiny: ScrutinyCase | undefined;
    if (ret.riskFlags.length > 0) {
      ret.status = 'UNDER_SCRUTINY';
      const jur = jurisdictions.find(
        (j) => j.id === ret.jurisdictionId,
      );
      const officerId = jur?.officerUserIds[0] ?? 'usr-pto-1';
      const officer = this.storage.db.users.find((u) => u.id === officerId);
      createdScrutiny = {
        id: `SCR-${randomUUID()}`,
        caseNo: `SCR-${ret.jurisdictionId.replace('JUR-', '')}-2026-${String(
          scrutinyCases.length + 20,
        ).padStart(3, '0')}`,
        unitId: ret.unitId,
        unitName: ret.unitName,
        jurisdictionId: ret.jurisdictionId,
        returnId: ret.id,
        period: ret.period,
        riskReasons: ret.riskFlags.map(
          (f) => `${f} triggered during return filing`,
        ),
        assignedOfficerId: officerId,
        assignedOfficerName: officer?.fullName ?? 'Assigned PT Officer',
        status: 'FLAGGED',
        replies: [],
        hearings: [],
        timeline: [
          {
            at: signedAt,
            actor: 'SYSTEM_RISK_ENGINE',
            action: `Auto-flagged return ${ackNo} (${ret.riskFlags.join(', ')}) and routed to ${officer?.fullName ?? 'PT Officer'}`,
          },
        ],
        createdAt: signedAt,
      };
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('SCRUTINY_CASE', createdScrutiny);
      } else {
        this.storage.db.scrutinyCases.unshift(createdScrutiny);
      }
    }

    if (this.workflowPersistence) {
      await this.workflowPersistence.save('PT_RETURN', ret);
    } else {
      this.storage.save();
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'RETURN_SIGNED_FILED',
      entityType: 'PtReturn',
      entityId: ackNo,
      summary: `e-Signed & filed ${ret.returnType} return ${ackNo} for ${ret.period} (Net ₹${challanTaxDue})`,
      source: body.eSignMethod,
    });

    return {
      returnRecord: ret,
      challan: generatedChallan,
      scrutinyCase: createdScrutiny,
    };
  }
}
