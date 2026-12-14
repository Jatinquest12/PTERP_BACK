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
import { assertMakerChecker, hasUnitPermission } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  ChallanRecord,
  DemandRecord,
  PaymentException,
  PtStatementRecord,
  PtStatementLineRecord,
  PtEmployeePaymentRecord,
  UnitMaster,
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
import {
  parsePtStatementCsv,
  type ParsedPtStatement,
} from './pt-statement-import.js';
import { convertXlsxBufferToCsvText } from './xlsx-reader.js';
import {
  PtPaymentPersistenceService,
  type PtPaymentReceiptData,
} from './pt-payment-persistence.service.js';
import {
  type PtPaymentMode,
  type PtPaymentOutcome,
  SimulatedPtPaymentGateway,
} from './pt-payment-gateway.js';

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
  employeePreview: Array<{ lineNumber: number; name: string; professionalTax: number }>;
  previewTruncated: boolean;
}

export interface PtStatementPreview {
  unitId: string;
  unitName: string;
  period: string;
  employeeCount: number;
  rowCount: number;
  totalWages?: number;
  totalPt: number;
  employeePreview: Array<{ lineNumber: number; name: string; professionalTax: number }>;
  errors: ParsedPtStatement['errors'];
  previewTruncated: boolean;
}

const PT_STATEMENT_PREVIEW_LIMIT = 5000;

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
    @Optional() private readonly ptPaymentPersistence?: PtPaymentPersistenceService,
    @Optional() private readonly ptPaymentGateway?: SimulatedPtPaymentGateway,
  ) {
    assertProductionDependencies('PaymentsService', {
      workflowPersistence,
      masterPersistence,
      registrationPersistence,
      ptPaymentPersistence,
      ptPaymentGateway,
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

  private async preparePtStatementUpload(
    auth: AuthenticatedContext,
    body: PtStatementUpload,
    file: PtStatementUploadFile | undefined,
  ): Promise<{
    unit: UnitMaster;
    unitId: string;
    period: string;
    projectName?: string;
    parsed: ParsedPtStatement;
    fileSha256: string;
    fileName: string;
  }> {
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
    if (file.originalname.toLowerCase().endsWith('.xlsx')) {
      csvText = convertXlsxBufferToCsvText(file.buffer);
    } else if (
      file.buffer.length >= 2 &&
      file.buffer[0] === 0xff &&
      file.buffer[1] === 0xfe
    ) {
      csvText = new TextDecoder('utf-16le').decode(file.buffer.subarray(2));
    } else {
      try {
        csvText = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
      } catch {
        throw new BadRequestException(
          'CSV file must use UTF-8 encoding (or upload a .xlsx workbook).',
        );
      }
    }
    const parsed = parsePtStatementCsv(csvText);
    const fileSha256 = createHash('sha256').update(file.buffer).digest('hex');
    const fileName = Array.from(file.originalname)
      .filter(
        (character) =>
          character !== '/' &&
          character !== '\\' &&
          character.charCodeAt(0) >= 0x20 &&
          character.charCodeAt(0) !== 0x7f,
      )
      .join('')
      .trim()
      .slice(0, 120);
    return {
      unit,
      unitId,
      period,
      projectName,
      parsed,
      fileSha256,
      fileName: fileName || 'pt-statement.csv',
    };
  }

  async previewPtStatement(
    auth: AuthenticatedContext,
    body: PtStatementUpload,
    file: PtStatementUploadFile | undefined,
  ): Promise<PtStatementPreview> {
    const prepared = await this.preparePtStatementUpload(auth, body, file);
    return {
      unitId: prepared.unitId,
      unitName: prepared.unit.name,
      period: prepared.period,
      employeeCount: prepared.parsed.employeeCount,
      rowCount:
        prepared.parsed.employeeCount + prepared.parsed.errors.length,
      totalWages: prepared.parsed.totalWages,
      totalPt: prepared.parsed.totalPt,
      employeePreview: prepared.parsed.employees
        .slice(0, PT_STATEMENT_PREVIEW_LIMIT)
        .map(({ name, pt }, index) => ({
          lineNumber: index + 1,
          name,
          professionalTax: pt,
        })),
      errors: prepared.parsed.errors,
      previewTruncated:
        prepared.parsed.employeeCount > PT_STATEMENT_PREVIEW_LIMIT,
    };
  }

  async importPtStatement(
    auth: AuthenticatedContext,
    body: PtStatementUpload,
    file: PtStatementUploadFile | undefined,
  ): Promise<PtStatementImportResult> {
    const prepared = await this.preparePtStatementUpload(auth, body, file);
    const { unit, unitId, period, projectName, parsed, fileSha256, fileName } =
      prepared;
    if (parsed.errors.length > 0) {
      throw new BadRequestException(
        `Fix ${parsed.errors.length} invalid CSV row(s) before confirming the import.`,
      );
    }
    if (parsed.employees.length === 0) {
      throw new BadRequestException('CSV contains no valid employee rows.');
    }
    const withPreview = (statement: PtStatementRecord): PtStatementImportResult => ({
      ...statement,
      employeePreview: parsed.employees
        .slice(0, PT_STATEMENT_PREVIEW_LIMIT)
        .map(({ name, pt }, index) => ({
          lineNumber: index + 1,
          name,
          professionalTax: pt,
        })),
      previewTruncated: parsed.employeeCount > PT_STATEMENT_PREVIEW_LIMIT,
    });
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

    const statement: PtStatementRecord = {
      id: `PTST-${randomUUID()}`,
      unitId,
      unitName: unit.name,
      projectName,
      period,
      sourceFileName: fileName,
      employeeCount: parsed.employeeCount,
      totalWages: parsed.totalWages,
      totalPt: parsed.totalPt,
      fileSha256,
      status: 'READY',
      uploadedBy: auth.user.id,
      uploadedAt: new Date().toISOString(),
    };

    try {
      if (this.ptPaymentPersistence) {
        await this.ptPaymentPersistence.saveStatement(
          statement,
          parsed.employees.map(({ name, pt }) => ({ name, pt })),
        );
      } else if (this.workflowPersistence) {
        await this.workflowPersistence.insert('PT_STATEMENT', statement);
        this.storage.db.ptStatementLines.unshift(
          ...parsed.employees.map(({ name, pt }, index) => ({
            id: randomUUID(),
            unitId,
            statementId: statement.id,
            lineNumber: index + 1,
            employeeName: name,
            ptAmount: pt,
            status: 'UNPAID' as const,
            createdAt: new Date().toISOString(),
          })),
        );
      } else {
        this.storage.db.ptStatements.unshift(statement);
        this.storage.db.ptStatementLines.unshift(
          ...parsed.employees.map(({ name, pt }, index) => ({
            id: randomUUID(),
            unitId,
            statementId: statement.id,
            lineNumber: index + 1,
            employeeName: name,
            ptAmount: pt,
            status: 'UNPAID' as const,
            createdAt: new Date().toISOString(),
          })),
        );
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

  async listPtStatementLines(
    auth: AuthenticatedContext,
    statementId: string,
  ): Promise<PtStatementLineRecord[]> {
    const statement = await this.findWorkflow<PtStatementRecord>(
      'PT_STATEMENT',
      statementId,
      this.storage.db.ptStatements,
    );
    if (!statement) throw new NotFoundException('PT statement not found.');
    this.assertPtStatementUnitAccess(auth, statement.unitId);
    if (this.ptPaymentPersistence) {
      return this.ptPaymentPersistence.listStatementLines(
        statement.unitId,
        statement.id,
      );
    }
    return this.storage.db.ptStatementLines
      .filter(
        (line) =>
          line.unitId === statement.unitId &&
          line.statementId === statement.id,
      )
      .sort((left, right) => left.lineNumber - right.lineNumber);
  }

  async listPtStatementPayments(
    auth: AuthenticatedContext,
    statementId: string,
  ): Promise<PtEmployeePaymentRecord[]> {
    const statement = await this.findWorkflow<PtStatementRecord>(
      'PT_STATEMENT',
      statementId,
      this.storage.db.ptStatements,
    );
    if (!statement) throw new NotFoundException('PT statement not found.');
    this.assertPtStatementUnitAccess(auth, statement.unitId);
    if (this.ptPaymentPersistence) {
      return this.ptPaymentPersistence.listStatementPayments(
        statement.unitId,
        statement.id,
      );
    }
    return this.storage.db.ptEmployeePayments
      .filter(
        (payment) =>
          payment.unitId === statement.unitId &&
          payment.statementId === statement.id,
      )
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async createPtPaymentOrder(
    auth: AuthenticatedContext,
    statementId: string,
    body: {
      lineIds?: string[];
      paymentMode: PtPaymentMode;
      idempotencyKey: string;
    },
  ) {
    requireSimulationEnabled('PT payment');
    const statement = await this.findWorkflow<PtStatementRecord>(
      'PT_STATEMENT',
      statementId,
      this.storage.db.ptStatements,
    );
    if (!statement) throw new NotFoundException('PT statement not found.');
    this.assertPtStatementUnitAccess(auth, statement.unitId);
    if (!['UPI', 'CARD', 'NET_BANKING'].includes(body.paymentMode)) {
      throw new BadRequestException('Select a supported payment method.');
    }
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(body.idempotencyKey)) {
      throw new BadRequestException('A valid idempotency key is required.');
    }

    const existing = this.ptPaymentPersistence
      ? await this.ptPaymentPersistence.findPaymentByIdempotencyKey(
          statement.unitId,
          body.idempotencyKey,
        )
      : this.storage.db.ptEmployeePayments.find(
          (payment) =>
            payment.unitId === statement.unitId &&
            payment.idempotencyKey === body.idempotencyKey,
        );
    if (existing) {
      const employees = await this.listPtStatementLines(auth, statementId);
      return {
        payment: existing,
        employees: employees.filter((line) => line.paymentId === existing.id),
      };
    }

    const allLines = await this.listPtStatementLines(auth, statementId);
    const requestedIds = body.lineIds
      ? [...new Set(body.lineIds)]
      : allLines.filter((line) => line.status === 'UNPAID').map((line) => line.id);
    if (requestedIds.length === 0 || requestedIds.length !== (body.lineIds?.length ?? requestedIds.length)) {
      throw new BadRequestException('Select at least one unpaid employee.');
    }
    const selected = allLines.filter((line) => requestedIds.includes(line.id));
    if (
      selected.length !== requestedIds.length ||
      selected.some((line) => line.status !== 'UNPAID')
    ) {
      throw new ConflictException(
        'One or more selected employees are already being paid or have been paid.',
      );
    }
    const amountPaise = selected.reduce(
      (total, line) => total + Math.round(line.ptAmount * 100),
      0,
    );
    if (amountPaise <= 0) {
      throw new BadRequestException('The selected employees have no PT due.');
    }

    const gateway = this.ptPaymentGateway ?? new SimulatedPtPaymentGateway();
    const gatewayOrder = await gateway.createOrder({
      amount: amountPaise / 100,
      paymentMode: body.paymentMode,
    });
    const payment = this.ptPaymentPersistence
      ? await this.ptPaymentPersistence.reservePayment({
          unitId: statement.unitId,
          statementId,
          lineIds: requestedIds,
          paymentMode: body.paymentMode,
          idempotencyKey: body.idempotencyKey,
          transactionId: gatewayOrder.transactionId,
        })
      : this.reserveLocalPtPayment(
          statement,
          selected,
          body.paymentMode,
          body.idempotencyKey,
          gatewayOrder.transactionId,
        );
    const employees = await this.listPtStatementLines(auth, statementId);
    return {
      payment,
      employees: employees.filter((line) => line.paymentId === payment.id),
    };
  }

  private reserveLocalPtPayment(
    statement: PtStatementRecord,
    selected: PtStatementLineRecord[],
    paymentMode: PtPaymentMode,
    idempotencyKey: string,
    transactionId: string,
  ): PtEmployeePaymentRecord {
    const existing = this.storage.db.ptEmployeePayments.find(
      (payment) =>
        payment.unitId === statement.unitId &&
        payment.idempotencyKey === idempotencyKey,
    );
    if (existing) return existing;
    if (selected.some((line) => line.status !== 'UNPAID')) {
      throw new ConflictException(
        'One or more selected employees are already being paid or have been paid.',
      );
    }
    const amount =
      selected.reduce((total, line) => total + Math.round(line.ptAmount * 100), 0) /
      100;
    const payment: PtEmployeePaymentRecord = {
      id: randomUUID(),
      unitId: statement.unitId,
      statementId: statement.id,
      amount,
      employeeCount: selected.length,
      paymentMode,
      status: 'PENDING',
      idempotencyKey,
      transactionId,
      createdAt: new Date().toISOString(),
    };
    this.storage.db.ptEmployeePayments.unshift(payment);
    for (const line of selected) {
      line.status = 'PENDING';
      line.paymentId = payment.id;
    }
    this.storage.save();
    return payment;
  }

  async confirmPtPayment(
    auth: AuthenticatedContext,
    statementId: string,
    paymentId: string,
    outcome: PtPaymentOutcome,
  ) {
    requireSimulationEnabled('PT payment');
    const statement = await this.findWorkflow<PtStatementRecord>(
      'PT_STATEMENT',
      statementId,
      this.storage.db.ptStatements,
    );
    if (!statement) throw new NotFoundException('PT statement not found.');
    this.assertPtStatementUnitAccess(auth, statement.unitId);
    const payment = this.ptPaymentPersistence
      ? await this.ptPaymentPersistence.findPayment(statement.unitId, paymentId)
      : this.storage.db.ptEmployeePayments.find(
          (item) => item.id === paymentId && item.unitId === statement.unitId,
        );
    if (!payment || payment.statementId !== statementId) {
      throw new NotFoundException('PT payment not found.');
    }
    const gateway =
      this.ptPaymentGateway ?? new SimulatedPtPaymentGateway();
    const gatewayResult =
      outcome === 'FAILED'
        ? await gateway.fail(payment.transactionId)
        : await gateway.confirm(payment.transactionId);
    const result = this.ptPaymentPersistence
      ? await this.ptPaymentPersistence.completePayment(
          statement.unitId,
          paymentId,
          gatewayResult.status,
        )
      : this.completeLocalPtPayment(statement, payment, gatewayResult.status);
    if (payment.status === 'PENDING') {
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action:
          gatewayResult.status === 'SUCCESS'
            ? 'PT_EMPLOYEE_PAYMENT_SUCCEEDED'
            : 'PT_EMPLOYEE_PAYMENT_FAILED',
        entityType: 'PtEmployeePayment',
        entityId: paymentId,
        summary: `${gatewayResult.status === 'SUCCESS' ? 'Simulated payment' : 'Simulated payment failure'} for ${result.payment.employeeCount} employee(s), ${statement.unitName}, ${statement.period}`,
        source: 'SIMULATED_GATEWAY',
      });
    }
    return result;
  }

  private completeLocalPtPayment(
    statement: PtStatementRecord,
    payment: PtEmployeePaymentRecord,
    outcome: PtPaymentOutcome,
  ): PtPaymentReceiptData {
    if (payment.status === 'PENDING') {
      const employees = this.storage.db.ptStatementLines.filter(
        (line) => line.paymentId === payment.id && line.unitId === payment.unitId,
      );
      if (employees.length === 0) {
        throw new ConflictException('No employees are reserved for this payment.');
      }
      payment.confirmedAt = new Date().toISOString();
      if (outcome === 'FAILED') {
        payment.status = 'FAILED';
        for (const employee of employees) {
          employee.status = 'UNPAID';
          delete employee.paymentId;
        }
      } else {
        payment.status = 'SUCCESS';
        const sequence = this.storage.db.ptReceiptSequences[payment.unitId] ?? 1;
        this.storage.db.ptReceiptSequences[payment.unitId] = sequence + 1;
        const unitKey = payment.unitId.replace(/[^a-z0-9]/gi, '').toUpperCase();
        payment.receiptNumber = `RCPT-${unitKey}-${String(sequence).padStart(6, '0')}`;
        for (const employee of employees) employee.status = 'PAID';
        const hasUnpaid = this.storage.db.ptStatementLines.some(
          (line) =>
            line.unitId === payment.unitId &&
            line.statementId === statement.id &&
            line.status !== 'PAID',
        );
        if (!hasUnpaid) {
          statement.status = 'PAID';
          statement.receiptNo = payment.receiptNumber;
        }
      }
      this.storage.save();
    }
    return {
      payment,
      statement,
      employees: this.storage.db.ptStatementLines
        .filter((line) => line.paymentId === payment.id && line.unitId === payment.unitId)
        .sort((left, right) => left.lineNumber - right.lineNumber),
    };
  }

  async getPtPaymentReceipt(
    auth: AuthenticatedContext,
    statementId: string,
    paymentId: string,
  ): Promise<PtPaymentReceiptData> {
    const statement = await this.findWorkflow<PtStatementRecord>(
      'PT_STATEMENT',
      statementId,
      this.storage.db.ptStatements,
    );
    if (!statement) throw new NotFoundException('PT statement not found.');
    this.assertPtStatementUnitAccess(auth, statement.unitId);
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(statement.unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((candidate) => candidate.id === statement.unitId);
    const unitAddress = unit?.address;
    if (this.ptPaymentPersistence) {
      const receipt = await this.ptPaymentPersistence.getReceipt(
        statement.unitId,
        paymentId,
      );
      if (receipt.statement.id !== statementId) {
        throw new NotFoundException('PT payment receipt not found.');
      }
      return unitAddress ? { ...receipt, unitAddress } : receipt;
    }
    const payment = this.storage.db.ptEmployeePayments.find(
      (item) => item.id === paymentId && item.unitId === statement.unitId,
    );
    if (
      !payment ||
      payment.statementId !== statementId ||
      payment.status !== 'SUCCESS' ||
      !payment.receiptNumber
    ) {
      throw new NotFoundException('A successful payment receipt is not available.');
    }
    return {
      payment,
      statement,
      employees: this.storage.db.ptStatementLines
        .filter((line) => line.paymentId === payment.id)
        .sort((left, right) => left.lineNumber - right.lineNumber),
      ...(unitAddress ? { unitAddress } : {}),
    };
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
    if (
      auth.effectiveRole === 'UNIT' &&
      !hasUnitPermission(auth.user, 'ACCOUNTS_CHALLAN_MANAGE')
    ) {
      throw new ForbiddenException(
        'Missing ACCOUNTS_CHALLAN_MANAGE permission. HR users cannot generate challans.',
      );
    }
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
      auth.effectiveRole === 'UNIT' &&
      !hasUnitPermission(auth.user, 'ACCOUNTS_PAYMENT_INITIATE')
    ) {
      throw new ForbiddenException(
        'Missing ACCOUNTS_PAYMENT_INITIATE permission. Only authorised Accounts users may pay PT.',
      );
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
