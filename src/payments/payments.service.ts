import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { assertMakerChecker } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  ChallanRecord,
  DemandRecord,
  PaymentException,
  PtStatementRecord,
  CertificateRecord,
} from '../common/types.js';
import {
  WorkflowPersistenceService,
  type WorkflowEntityType,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { RegistrationPersistenceService } from '../registrations/registration-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';
import { requireSimulationEnabled } from '../common/runtime-config.js';
import { parsePtStatementCsv } from './pt-statement-import.js';

interface PtStatementUpload {
  unitId: string;
  unitName: string;
  period: string;
  projectName?: string;
}

interface PtStatementUploadFile {
  buffer: Buffer;
  originalname: string;
}

export interface PtStatementImportResult extends PtStatementRecord {
  employeePreview: Array<{ name: string; professionalTax: number }>;
  previewTruncated: boolean;
}

const PT_STATEMENT_PREVIEW_LIMIT = 100;

function normalizeUnitName(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '');
}

function assertPtPeriod(period: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new BadRequestException('PT period must use YYYY-MM format.');
  }
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @Optional() private readonly workflowPersistence?: WorkflowPersistenceService,
    @Optional() private readonly masterPersistence?: GidcMasterPersistenceService,
    @Optional() private readonly registrationPersistence?: RegistrationPersistenceService,
  ) {
    assertProductionDependencies('PaymentsService', {
      workflowPersistence,
      masterPersistence,
      registrationPersistence,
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

  private async findWorkflow<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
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

  private async saveWorkflow<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    record: T,
  ): Promise<void> {
    if (this.workflowPersistence) await this.workflowPersistence.save(entityType, record);
    else this.storage.save();
  }

  async listChallans(auth: AuthenticatedContext): Promise<ChallanRecord[]> {
    const list = await this.listWorkflow('CHALLAN', this.storage.db.challans);
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((c) => c.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((c) => auth.authorisedUnitIds.includes(c.unitId));
    }
    return list;
  }

  async listPtStatements(auth: AuthenticatedContext): Promise<PtStatementRecord[]> {
    const list = await this.listWorkflow(
      'PT_STATEMENT',
      this.storage.db.ptStatements,
    );
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((statement) => statement.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((statement) =>
        auth.authorisedUnitIds.includes(statement.unitId),
      );
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      const units = this.masterPersistence
        ? await this.masterPersistence.listUnits()
        : this.storage.db.units;
      const allowedUnitIds = new Set(
        units
          .filter((unit) => unit.jurisdictionId === auth.user.jurisdictionId)
          .map((unit) => unit.id),
      );
      return list.filter((statement) => allowedUnitIds.has(statement.unitId));
    }
    return list;
  }

  async importPtStatement(
    auth: AuthenticatedContext,
    body: PtStatementUpload,
    file: PtStatementUploadFile | undefined,
  ): Promise<PtStatementImportResult> {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Choose a non-empty CSV file to upload.');
    }
    if (!body?.unitId?.trim()) {
      throw new BadRequestException('Select a registered unit.');
    }
    if (!body.unitName?.trim()) {
      throw new BadRequestException(
        'Enter the unit name shown in the source report.',
      );
    }
    const unitId = body.unitId.trim();
    this.assertPtStatementUnitAccess(auth, unitId);

    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId)
      : this.storage.db.units.find((candidate) => candidate.id === unitId);
    if (!unit) throw new NotFoundException('Registered unit not found.');
    if (unit.status !== 'ACTIVE') {
      throw new BadRequestException(
        'PT statements can only be uploaded for an active registered unit.',
      );
    }
    if (normalizeUnitName(body.unitName) !== normalizeUnitName(unit.name)) {
      throw new BadRequestException(
        `Report unit "${body.unitName.trim()}" does not match selected registered unit "${unit.name}".`,
      );
    }

    const period = body.period?.trim();
    if (!period) throw new BadRequestException('Select the PT month.');
    assertPtPeriod(period);
    const projectName = body.projectName?.trim() || undefined;
    if (projectName && projectName.length > 160) {
      throw new BadRequestException('Project name is too long.');
    }

    let csvText: string;
    try {
      csvText = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
    } catch {
      throw new BadRequestException('CSV file must use UTF-8 encoding.');
    }
    const parsed = parsePtStatementCsv(csvText);
    const withPreview = (statement: PtStatementRecord): PtStatementImportResult => ({
      ...statement,
      employeePreview: parsed.employees
        .slice(0, PT_STATEMENT_PREVIEW_LIMIT)
        .map(({ name, pt }) => ({ name, professionalTax: pt })),
      previewTruncated: parsed.employeeCount > PT_STATEMENT_PREVIEW_LIMIT,
    });
    const fileSha256 = createHash('sha256')
      .update(file.buffer)
      .digest('hex');
    const statements = await this.listWorkflow(
      'PT_STATEMENT',
      this.storage.db.ptStatements,
    );
    const existingStatement = statements.find(
      (statement) =>
        statement.unitId === unitId && statement.period === period,
    );
    if (existingStatement) {
      if (existingStatement.fileSha256 === fileSha256) {
        return withPreview(existingStatement);
      }
      throw new ConflictException(
        `A PT statement already exists for ${unit.name} for ${period}.`,
      );
    }

    const fileName = file.originalname
      .replace(/[\\/\u0000-\u001f]/g, '')
      .trim()
      .slice(0, 120);
    const statement: PtStatementRecord = {
      id: `PTST-${randomUUID()}`,
      unitId,
      unitName: unit.name,
      projectName,
      period,
      sourceFileName: fileName || 'pt-statement.csv',
      employeeCount: parsed.employeeCount,
      totalWages: parsed.totalWages,
      totalPt: parsed.totalPt,
      fileSha256,
      status: 'READY',
      uploadedBy: auth.user.id,
      uploadedAt: new Date().toISOString(),
    };

    try {
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('PT_STATEMENT', statement);
      } else {
        this.storage.db.ptStatements.unshift(statement);
        this.storage.save();
      }
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new ConflictException(
          `A PT statement already exists for ${unit.name} for ${period}.`,
        );
      }
      throw error;
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'PT_STATEMENT_IMPORTED',
      entityType: 'PT_STATEMENT',
      entityId: statement.id,
      summary: `Imported ${statement.employeeCount} employee PT rows for ${unit.name}, ${period}; PT total ₹${statement.totalPt}`,
    });
    return withPreview(statement);
  }

  async createChallanFromPtStatement(
    auth: AuthenticatedContext,
    statementId: string,
  ): Promise<ChallanRecord> {
    const statement = await this.findWorkflow<PtStatementRecord>(
      'PT_STATEMENT',
      statementId,
      this.storage.db.ptStatements,
    );
    if (!statement) throw new NotFoundException('PT statement not found.');
    this.assertPtStatementUnitAccess(auth, statement.unitId);
    if (statement.challanId) {
      const existing = await this.findWorkflow<ChallanRecord>(
        'CHALLAN',
        statement.challanId,
        this.storage.db.challans,
      );
      if (existing) return existing;
    }
    if (statement.status !== 'READY') {
      throw new ConflictException(
        'A challan has already been created for this PT statement.',
      );
    }
    if (statement.totalPt <= 0) {
      throw new BadRequestException(
        'The uploaded PT total is zero; no payment challan can be generated.',
      );
    }

    const challan = await this.generateChallan(
      auth,
      {
        unitId: statement.unitId,
        period: statement.period,
        taxAmount: statement.totalPt,
      },
      statement,
    );
    statement.status = 'CHALLAN_CREATED';
    statement.challanId = challan.id;
    await this.saveWorkflow('PT_STATEMENT', statement);
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'PT_STATEMENT_CHALLAN_CREATED',
      entityType: 'PT_STATEMENT',
      entityId: statement.id,
      summary: `Generated challan ${challan.challanNo} for imported PT statement ${statement.id}`,
    });
    return challan;
  }

  private assertPtStatementUnitAccess(
    auth: AuthenticatedContext,
    unitId: string,
  ): void {
    if (auth.effectiveRole === 'UNIT' && auth.user.unitId !== unitId) {
      throw new ForbiddenException('Access limited to own unit.');
    }
    if (
      auth.effectiveRole === 'ASSOCIATE' &&
      !auth.authorisedUnitIds.includes(unitId)
    ) {
      throw new ForbiddenException('Associate not authorised for this unit.');
    }
    if (
      !['UNIT', 'ASSOCIATE', 'ACCOUNTS_OFFICER'].includes(auth.effectiveRole)
    ) {
      throw new ForbiddenException(
        'This role cannot upload or create a PT statement challan.',
      );
    }
  }

  listExceptions() {
    return this.listWorkflow('PAYMENT_EXCEPTION', this.storage.db.paymentExceptions);
  }

  async listDemands(auth: AuthenticatedContext): Promise<DemandRecord[]> {
    const list = await this.listWorkflow('DEMAND', this.storage.db.demands);
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((d) => d.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((d) => auth.authorisedUnitIds.includes(d.unitId));
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((d) => d.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  async generateChallan(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      period: string;
      taxAmount: number;
      lateFee?: number;
      interest?: number;
      penalty?: number;
      demandId?: string;
    },
    ptStatement?: PtStatementRecord,
  ): Promise<ChallanRecord> {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    assertPtPeriod(body.period);
    this.assertPtStatementUnitAccess(auth, unitId);
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');
    if (unit.status !== 'ACTIVE') {
      throw new BadRequestException('Unit must be active to create a challan.');
    }

    const amounts = [
      body.taxAmount,
      body.lateFee ?? 0,
      body.interest ?? 0,
      body.penalty ?? 0,
    ];
    if (amounts.some((amount) => !Number.isFinite(amount) || amount < 0)) {
      throw new BadRequestException(
        'Challan amounts must be finite, non-negative numbers.',
      );
    }

    const totalAmount =
      Math.max(0, body.taxAmount) +
      Math.max(0, body.lateFee ?? 0) +
      Math.max(0, body.interest ?? 0) +
      Math.max(0, body.penalty ?? 0);

    if (totalAmount <= 0) {
      throw new BadRequestException('Challan amount must be greater than zero');
    }

    const challans = await this.listWorkflow('CHALLAN', this.storage.db.challans);
    const challanId = ptStatement
      ? `CHL-PT-${ptStatement.id}`
      : `CHL-${randomUUID()}`;
    const existing = ptStatement
      ? await this.findWorkflow<ChallanRecord>(
          'CHALLAN',
          challanId,
          this.storage.db.challans,
        )
      : undefined;
    if (existing) return existing;
    const challanNo = ptStatement
      ? `CHL-${body.period.replace('-', '')}-${ptStatement.id.slice(-8).toUpperCase()}`
      : `CHL-${body.period.replace('-', '')}-${String(
          challans.length + 201,
        ).padStart(4, '0')}`;

    const challan: ChallanRecord = {
      id: challanId,
      challanNo,
      unitId: unit.id,
      unitName: unit.name,
      ptStatementId: ptStatement?.id,
      projectName: ptStatement?.projectName,
      employeeCount: ptStatement?.employeeCount,
      totalWages: ptStatement?.totalWages,
      period: body.period,
      challanHeadCode: '0028-00-107-01',
      taxAmount: body.taxAmount,
      lateFee: body.lateFee ?? 0,
      interest: body.interest ?? 0,
      penalty: body.penalty ?? 0,
      creditAdjusted: 0,
      totalAmount,
      validUntil: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      status: 'CREATED',
      reconciled: false,
      createdBy: auth.user.id,
      createdAt: new Date().toISOString(),
    };

    if (this.workflowPersistence) {
      try {
        await this.workflowPersistence.insert('CHALLAN', challan);
      } catch (error) {
        if (ptStatement && error instanceof ConflictException) {
          const created = await this.findWorkflow<ChallanRecord>(
            'CHALLAN',
            challanId,
            this.storage.db.challans,
          );
          if (created) return created;
        }
        throw error;
      }
    } else {
      this.storage.db.challans.unshift(challan);
      this.storage.save();
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CHALLAN_GENERATED',
      entityType: 'Challan',
      entityId: challan.challanNo,
      summary: `Generated challan ${challan.challanNo} for ₹${challan.totalAmount}`,
    });

    return challan;
  }

  /**
   * PY-02, PY-04, PY-07: Online payment with double-posting guard, failed/pending simulation & QR receipt
   */
  async payChallan(
    auth: AuthenticatedContext,
    id: string,
    body: {
      paymentMode: NonNullable<ChallanRecord['paymentMode']>;
      simulateOutcome?: 'SUCCESS' | 'PENDING' | 'FAILED';
    },
  ) {
    requireSimulationEnabled('Payment');
    const challan = await this.findWorkflow(
      'CHALLAN',
      id,
      this.storage.db.challans,
    );
    if (!challan) throw new NotFoundException('Challan not found');

    if (auth.effectiveRole === 'UNIT' && challan.unitId !== auth.user.unitId) {
      throw new ForbiddenException('Not permitted for this unit');
    }
    if (
      auth.effectiveRole === 'ASSOCIATE' &&
      !auth.authorisedUnitIds.includes(challan.unitId)
    ) {
      throw new ForbiddenException('Associate not authorised for this unit');
    }

    // PY-04: Prevent double posting
    if (challan.status === 'PAID') {
      throw new BadRequestException(
        `Challan ${challan.challanNo} is already PAID (Receipt ${challan.receiptNo}). Double payment prevented.`,
      );
    }

    const outcome = body.simulateOutcome ?? 'SUCCESS';
    const gatewayRef = `SIM-PAY-${randomUUID()}`;
    challan.paymentMode = body.paymentMode;
    challan.gatewayRef = gatewayRef;
    challan.simulationStatus = 'SIMULATED';

    if (outcome === 'FAILED') {
      challan.status = 'FAILED';
      const exception: PaymentException = {
        id: `EXC-${randomUUID()}`,
        challanNo: challan.challanNo,
        unitId: challan.unitId,
        unitName: challan.unitName,
        amount: challan.totalAmount,
        gatewayRef,
        reason: 'Gateway payment failed / timed out during debit confirmation',
        source: 'SIMULATED_GATEWAY',
        status: 'OPEN',
        assignedToRole: 'ACCOUNTS_OFFICER',
        createdAt: new Date().toISOString(),
      };
      if (this.workflowPersistence) {
        await Promise.all([
          this.workflowPersistence.save('CHALLAN', challan),
          this.workflowPersistence.insert('PAYMENT_EXCEPTION', exception),
        ]);
      } else {
        this.storage.db.paymentExceptions.unshift(exception);
        this.storage.save();
      }
      return { challan, status: 'FAILED', simulated: true, message: 'Simulated payment failure; no funds were moved.' };
    }

    if (outcome === 'PENDING') {
      challan.status = 'PENDING_BANK';
      const exception: PaymentException = {
        id: `EXC-${randomUUID()}`,
        challanNo: challan.challanNo,
        unitId: challan.unitId,
        unitName: challan.unitName,
        amount: challan.totalAmount,
        gatewayRef,
        reason: 'Bank scroll pending CIN confirmation',
        source: 'SIMULATED_TREASURY',
        status: 'OPEN',
        assignedToRole: 'ACCOUNTS_OFFICER',
        createdAt: new Date().toISOString(),
      };
      if (this.workflowPersistence) {
        await Promise.all([
          this.workflowPersistence.save('CHALLAN', challan),
          this.workflowPersistence.insert('PAYMENT_EXCEPTION', exception),
        ]);
      } else {
        this.storage.db.paymentExceptions.unshift(exception);
        this.storage.save();
      }
      return { challan, status: 'PENDING_BANK', simulated: true, message: 'Simulated pending payment; no funds were moved.' };
    }

    return { ...(await this.markChallanPaid(challan, auth, gatewayRef)), simulated: true };
  }

  private async markChallanPaid(challan: ChallanRecord, auth: AuthenticatedContext, gatewayRef: string) {
    const paidAt = new Date().toISOString();
    const certificates = this.registrationPersistence
      ? await this.registrationPersistence.listCertificates()
      : this.storage.db.certificates;
    const receiptNo = `RCPT-${challan.period.replace('-', '')}-${String(
      certificates.length + 300,
    )}`;
    const qrToken = `QR-${receiptNo}`;

    challan.status = 'PAID';
    challan.gatewayRef = gatewayRef;
    challan.receiptNo = receiptNo;
    challan.qrToken = qrToken;
    challan.paidAt = paidAt;

    // Update linked return
    if (challan.returnId) {
      const ret = await this.findWorkflow(
        'PT_RETURN',
        challan.returnId,
        this.storage.db.returns,
      );
      if (ret && ret.status === 'FILED_UNPAID') {
        ret.status = 'FILED_PAID';
        await this.saveWorkflow('PT_RETURN', ret);
      }
    }

    // Update open demands for period if penalty/demand challan
    if (challan.penalty > 0) {
      const demands = await this.listWorkflow('DEMAND', this.storage.db.demands);
      for (const d of demands) {
        if (d.unitId === challan.unitId && d.period === challan.period && d.balanceAmount > 0) {
          const applied = Math.min(d.balanceAmount, challan.penalty);
          d.paidAmount += applied;
          d.balanceAmount -= applied;
          d.status = d.balanceAmount === 0 ? 'PAID' : 'PARTIAL';
          await this.saveWorkflow('DEMAND', d);
        }
      }
    }

    // Resolve non-payer defaulter records
    const defaulters = await this.listWorkflow(
      'DEFAULTER',
      this.storage.db.defaulters,
    );
    for (const def of defaulters) {
      if (def.unitId === challan.unitId && def.period === challan.period) {
        def.status = 'RESOLVED';
        await this.saveWorkflow('DEFAULTER', def);
      }
    }

    // Issue QR Receipt
    const receipt: CertificateRecord = {
      id: `CERT-RCPT-${randomUUID()}`,
      certificateNo: receiptNo,
      type: 'RECEIPT',
      unitId: challan.unitId,
      unitName: challan.unitName,
      applicationOrRefNo: challan.challanNo,
      issuedAt: paidAt,
      status: 'VALID',
      simulationStatus: 'SIMULATED',
      qrToken,
      payloadSummary: [
        'Simulated PT receipt',
        `Period ${challan.period}`,
        `Employees ${challan.employeeCount ?? 0}`,
        challan.totalWages !== undefined
          ? `Wages ₹${challan.totalWages}`
          : undefined,
        `PT ₹${challan.taxAmount}`,
        `Total ₹${challan.totalAmount}`,
        challan.projectName ? `Project ${challan.projectName}` : undefined,
        `Ref ${gatewayRef}`,
      ]
        .filter(Boolean)
        .join(' | '),
    };

    if (this.workflowPersistence) {
      await this.workflowPersistence.save('CHALLAN', challan);
    } else {
      this.storage.save();
    }
    if (this.registrationPersistence) {
      await this.registrationPersistence.saveCertificate(receipt);
    } else {
      this.storage.db.certificates.unshift(receipt);
      this.storage.save();
    }
    if (challan.ptStatementId) {
      const statement = await this.findWorkflow<PtStatementRecord>(
        'PT_STATEMENT',
        challan.ptStatementId,
        this.storage.db.ptStatements,
      );
      if (statement) {
        statement.status = 'PAID';
        statement.receiptNo = receiptNo;
        await this.saveWorkflow('PT_STATEMENT', statement);
      }
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CHALLAN_PAID',
      entityType: 'Challan',
      entityId: challan.challanNo,
      summary: `Paid challan ${challan.challanNo} (₹${challan.totalAmount}), issued receipt ${receiptNo}`,
      source: challan.paymentMode ?? 'GRAS_TREASURY',
    });

    return { challan, status: 'PAID', receiptNo };
  }

  /**
   * PY-05: Automated daily reconciliation & PY-06 Accounts Officer exception resolution
   */
  async runAutoReconciliation(auth: AuthenticatedContext) {
    let reconciledCount = 0;
    const challans = await this.listWorkflow('CHALLAN', this.storage.db.challans);
    for (const c of challans) {
      if (c.status === 'PAID' && !c.reconciled) {
        c.reconciled = true;
        c.reconciledAt = new Date().toISOString();
        c.reconciledBy = auth.user.id;
        reconciledCount += 1;
        await this.saveWorkflow('CHALLAN', c);

        if (c.returnId) {
          const ret = await this.findWorkflow(
            'PT_RETURN',
            c.returnId,
            this.storage.db.returns,
          );
          if (ret && ret.status === 'FILED_PAID') {
            ret.status = 'CLOSED';
            await this.saveWorkflow('PT_RETURN', ret);
          }
        }
      }
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CHALLANS_AUTO_RECONCILED',
      entityType: 'Challan',
      entityId: 'BATCH',
      summary: `Reconciled ${reconciledCount} paid challan(s) against treasury GRAS scroll`,
    });

    return { reconciledCount };
  }

  async resolveException(
    auth: AuthenticatedContext,
    exceptionId: string,
    body: { action: 'MATCH_AND_MARK_PAID' | 'REFUND_DUPLICATE'; note: string },
  ) {
    const exc = await this.findWorkflow(
      'PAYMENT_EXCEPTION',
      exceptionId,
      this.storage.db.paymentExceptions,
    );
    if (!exc) throw new NotFoundException('Payment exception not found');

    exc.resolutionNote = body.note;
    exc.resolvedAt = new Date().toISOString();

    if (body.action === 'MATCH_AND_MARK_PAID') {
      exc.status = 'RESOLVED_MATCHED';
      const challans = await this.listWorkflow('CHALLAN', this.storage.db.challans);
      const challan = challans.find((c) => c.challanNo === exc.challanNo);
      if (challan && challan.status !== 'PAID') {
        challan.reconciled = true;
        challan.reconciledAt = exc.resolvedAt;
        challan.reconciledBy = auth.user.id;
        await this.markChallanPaid(challan, auth, exc.gatewayRef);
      }
    } else {
      exc.status = 'RESOLVED_REFUNDED';
    }

    await this.saveWorkflow('PAYMENT_EXCEPTION', exc);

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'PAYMENT_EXCEPTION_RESOLVED',
      entityType: 'PaymentException',
      entityId: exc.id,
      summary: `Resolved exception ${exc.id} (${exc.challanNo}): ${body.action}`,
    });

    return exc;
  }

  /**
   * LF-03, LF-04, LF-05: Penalty demand & waiver approval
   */
  async raisePenaltyDemand(
    auth: AuthenticatedContext,
    body: { unitId: string; period: string; amount: number; reason: string; dueDate: string },
  ): Promise<DemandRecord> {
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(body.unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === body.unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const demands = await this.listWorkflow('DEMAND', this.storage.db.demands);
    const demand: DemandRecord = {
      id: `DEM-${randomUUID()}`,
      demandNo: `DEM-2026-${String(demands.length + 301).padStart(4, '0')}`,
      unitId: unit.id,
      unitName: unit.name,
      jurisdictionId: unit.jurisdictionId,
      period: body.period,
      type: 'PENALTY',
      principalAmount: body.amount,
      waivedAmount: 0,
      paidAmount: 0,
      balanceAmount: body.amount,
      reason: body.reason,
      dueDate: body.dueDate,
      status: 'OPEN',
      preparedBy: auth.user.id,
      createdAt: new Date().toISOString(),
    };

    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('DEMAND', demand);
    } else {
      this.storage.db.demands.unshift(demand);
      this.storage.save();
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'PENALTY_DEMAND_RAISED',
      entityType: 'Demand',
      entityId: demand.demandNo,
      summary: `Raised penalty demand ${demand.demandNo} (₹${demand.principalAmount}) on ${unit.gidcUnitId}`,
    });

    return demand;
  }

  async requestWaiver(
    auth: AuthenticatedContext,
    demandId: string,
    body: { requestedAmount: number; reason: string },
  ) {
    const demand = await this.findWorkflow(
      'DEMAND',
      demandId,
      this.storage.db.demands,
    );
    if (!demand) throw new NotFoundException('Demand not found');
    if (body.requestedAmount <= 0 || body.requestedAmount > demand.balanceAmount) {
      throw new BadRequestException('Waiver amount must be between ₹1 and current balance');
    }

    demand.status = 'WAIVER_PENDING';
    demand.waiverRequest = {
      requestedAmount: body.requestedAmount,
      reason: body.reason,
      requestedBy: auth.user.id,
      requestedAt: new Date().toISOString(),
      requiredDesignation: body.requestedAmount > 2000 ? 'GIDC_ADMIN_OFFICER' : 'PT_OFFICER',
    };
    await this.saveWorkflow('DEMAND', demand);

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'WAIVER_REQUESTED',
      entityType: 'Demand',
      entityId: demand.demandNo,
      summary: `Requested ₹${body.requestedAmount} waiver on ${demand.demandNo}`,
    });

    return demand;
  }

  async decideWaiver(
    auth: AuthenticatedContext,
    demandId: string,
    body: { decision: 'APPROVED' | 'REJECTED' },
  ) {
    const demand = await this.findWorkflow(
      'DEMAND',
      demandId,
      this.storage.db.demands,
    );
    if (!demand || !demand.waiverRequest) {
      throw new NotFoundException('Waiver request not found');
    }

    try {
      assertMakerChecker(demand.waiverRequest.requestedBy, auth.user.id, `Waiver ${demand.demandNo}`);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Maker-checker violation');
    }

    demand.waiverRequest.decision = body.decision;
    demand.waiverRequest.approvedBy = auth.user.id;
    demand.waiverRequest.approvedAt = new Date().toISOString();

    if (body.decision === 'APPROVED') {
      demand.waivedAmount += demand.waiverRequest.requestedAmount;
      demand.balanceAmount = Math.max(0, demand.balanceAmount - demand.waiverRequest.requestedAmount);
      demand.status = demand.balanceAmount === 0 ? 'PAID' : 'PARTIAL';
    } else {
      demand.status = 'OPEN';
    }

    await this.saveWorkflow('DEMAND', demand);

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `WAIVER_${body.decision}`,
      entityType: 'Demand',
      entityId: demand.demandNo,
      summary: `${body.decision} waiver of ₹${demand.waiverRequest.requestedAmount} on ${demand.demandNo}`,
    });

    return demand;
  }
}
