import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import {
  DEFAULT_UNIT_PERMISSIONS,
  hasUnitPermission,
  maskPan,
  sanitizeUser,
} from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  ChallanRecord,
  HelpdeskTicket,
  HrPtSubmissionRecord,
  NotificationItem,
  TemplateConfig,
  UnitMaster,
  UserAccount,
  VaultDocument,
  WorkflowSlaConfig,
} from '../common/types.js';
import {
  AuthPersistenceService,
  hashPasswordScrypt,
} from '../auth/auth-persistence.service.js';
import { EmployeePersistenceService } from '../employees/employee-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { UnitLedgerPersistenceService } from '../database/unit-ledger-persistence.service.js';
import {
  WorkflowPersistenceService,
  type WorkflowEntityType,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';
import { DocumentMalwareScannerService } from './document-malware-scanner.service.js';
import { VaultFileStorageService } from './vault-file-storage.service.js';

interface VaultUploadFile {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

const MAX_VAULT_FILE_BYTES = 10 * 1024 * 1024;
const VAULT_CATEGORIES = [
  'REGISTRATION',
  'RETURN',
  'CHALLAN',
  'NOTICE_ORDER',
  'EXEMPTION',
  'OTHER',
] as const;
const VAULT_STAFF_ROLES = [
  'SYSTEM_ADMIN',
  'GIDC_ADMIN_OFFICER',
  'LEADERSHIP_AUDITOR',
  'ACCOUNTS_OFFICER',
  'APPELLATE_AUTHORITY',
  'HELPDESK',
] as const;

function containsControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

@Injectable()
export class OperationsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly masterPersistence?: GidcMasterPersistenceService,
    private readonly ledgerPersistence?: UnitLedgerPersistenceService,
    private readonly workflowPersistence?: WorkflowPersistenceService,
    private readonly vaultFileStorage?: VaultFileStorageService,
    private readonly malwareScanner?: DocumentMalwareScannerService,
    @Optional() private readonly authPersistence?: AuthPersistenceService,
    @Optional() private readonly empPersistence?: EmployeePersistenceService,
  ) {
    assertProductionDependencies('OperationsService', {
      masterPersistence,
      ledgerPersistence,
      workflowPersistence,
      vaultFileStorage,
      malwareScanner,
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

  // --- Public & Master Lists ---
  async getPublicReferenceData() {
    return {
      estates: this.masterPersistence
        ? await this.masterPersistence.listEstateMasters()
        : this.storage.db.estates,
      jurisdictions: this.masterPersistence
        ? await this.masterPersistence.listJurisdictions()
        : this.storage.db.jurisdictions,
      forms: [
        { code: 'FORM-1', nameEn: 'Form 1 — PTRC Employer Registration', nameGu: 'ફોર્મ ૧ — PTRC નોંધણી' },
        { code: 'FORM-2', nameEn: 'Form 2 — PTEC Enrolment Certificate', nameGu: 'ફોર્મ ૨ — PTEC નામાંકન' },
        { code: 'FORM-5', nameEn: 'Form 5 — Monthly / Annual PT Return', nameGu: 'ફોર્મ ૫ — માસિક/વાર્ષિક PT રિટર્ન' },
        { code: 'CHALLAN-PT', nameEn: 'Challan 0028-00-107-01 — Treasury GRAS Payment', nameGu: 'ચલણ 0028-00-107-01 — GRAS ચુકવણી' },
      ],
    };
  }

  async listUnits(auth: AuthenticatedContext) {
    let units = this.masterPersistence
      ? await this.masterPersistence.listUnits()
      : this.storage.db.units;
    if (auth.effectiveRole === 'UNIT') {
      units = units.filter((u) => u.id === auth.user.unitId);
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      units = units.filter((u) => auth.authorisedUnitIds.includes(u.id));
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      units = units.filter((u) => u.jurisdictionId === auth.user.jurisdictionId);
    }
    return Promise.all(
      units.map(async (unit) => ({
        ...unit,
        pan: maskPan(unit.pan, auth.effectiveRole),
        creditBalance: this.ledgerPersistence
          ? await this.ledgerPersistence.getCreditBalance(unit.id)
          : this.storage.db.unitLedgers.find(
              (ledger) => ledger.unitId === unit.id,
            )?.creditBalance ?? 0,
      })),
    );
  }

  async addEstate(
    auth: AuthenticatedContext,
    body: { code: string; nameEn: string; nameGu: string; region: string; jurisdictionId: string; district: string },
  ) {
    if (auth.effectiveRole !== 'SYSTEM_ADMIN') {
      throw new ForbiddenException('Only System Admin may modify estate masters');
    }
    if (
      !body ||
      typeof body.code !== 'string' ||
      !body.code.trim() ||
      typeof body.nameEn !== 'string' ||
      !body.nameEn.trim() ||
      typeof body.nameGu !== 'string' ||
      !body.nameGu.trim() ||
      typeof body.region !== 'string' ||
      !body.region.trim() ||
      typeof body.district !== 'string' ||
      !body.district.trim() ||
      typeof body.jurisdictionId !== 'string' ||
      !body.jurisdictionId.trim()
    ) {
      throw new BadRequestException(
        'Estate code, bilingual name, district, region and jurisdiction are required.',
      );
    }
    if (this.masterPersistence) {
      await this.masterPersistence.findJurisdiction(body.jurisdictionId);
    } else if (
      !this.storage.db.jurisdictions.some(
        (item) => item.id === body.jurisdictionId,
      )
    ) {
      throw new NotFoundException('Jurisdiction not found.');
    }
    const est = { id: `EST-${randomUUID()}`, ...body };
    if (this.masterPersistence) {
      await this.masterPersistence.saveEstate(est);
    } else {
      this.storage.db.estates.push(est);
      this.storage.save();
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'ESTATE_MASTER_CREATED',
      entityType: 'EstateMaster',
      entityId: est.id,
      summary: `Created estate ${est.nameEn} (${est.code})`,
    });
    return est;
  }

  // --- Document Vault (DV-01) ---
  async listVaultDocuments(auth: AuthenticatedContext, unitIdFilter?: string): Promise<VaultDocument[]> {
    let docs = await this.listWorkflow<VaultDocument>(
      'VAULT_DOCUMENT',
      this.storage.db.vaultDocuments,
    );
    if (auth.effectiveRole === 'UNIT') {
      docs = docs.filter((d) => d.unitId === auth.user.unitId);
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      docs = docs.filter((d) => auth.authorisedUnitIds.includes(d.unitId));
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      const units = this.masterPersistence
        ? await this.masterPersistence.listUnits()
        : this.storage.db.units;
      const jurisdictions = new Set([
        ...(auth.user.jurisdictionId ? [auth.user.jurisdictionId] : []),
        ...(auth.delegatedJurisdictionIds ?? []),
      ]);
      const accessibleUnitIds = new Set(
        units
          .filter((unit) => jurisdictions.has(unit.jurisdictionId))
          .map((unit) => unit.id),
      );
      docs = docs.filter((doc) => accessibleUnitIds.has(doc.unitId));
    } else if (
      !VAULT_STAFF_ROLES.some((role) => role === auth.effectiveRole)
    ) {
      throw new ForbiddenException('You are not authorised to access the document vault.');
    }
    if (unitIdFilter) {
      docs = docs.filter((d) => d.unitId === unitIdFilter);
    }
    return docs;
  }

  private async assertVaultUnitAccess(
    auth: AuthenticatedContext,
    unitId: string,
  ): Promise<void> {
    if (auth.effectiveRole === 'UNIT') {
      if (auth.user.unitId !== unitId) {
        throw new ForbiddenException('Units may access documents only for their own unit.');
      }
      return;
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      if (!auth.authorisedUnitIds.includes(unitId)) {
        throw new ForbiddenException('Associate is not authorised for this unit.');
      }
      return;
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      const unit = this.masterPersistence
        ? await this.masterPersistence.findUnit(unitId)
        : this.storage.db.units.find((item) => item.id === unitId);
      if (!unit) throw new NotFoundException('Unit not found.');
      const jurisdictions = new Set([
        ...(auth.user.jurisdictionId ? [auth.user.jurisdictionId] : []),
        ...(auth.delegatedJurisdictionIds ?? []),
      ]);
      if (!jurisdictions.has(unit.jurisdictionId)) {
        throw new ForbiddenException('PT Officer may access documents only for an assigned jurisdiction.');
      }
      return;
    }
    if (
      !VAULT_STAFF_ROLES.some((role) => role === auth.effectiveRole)
    ) {
      throw new ForbiddenException('You are not authorised to access the document vault.');
    }
  }

  async uploadVaultDocument(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      category: VaultDocument['category'];
      title: string;
    } | undefined,
    file: VaultUploadFile,
  ): Promise<VaultDocument> {
    if (!this.vaultFileStorage) {
      throw new ServiceUnavailableException('Document storage is unavailable.');
    }
    if (!this.malwareScanner) {
      throw new ServiceUnavailableException(
        'Document malware scanning is unavailable.',
      );
    }
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Document details are required.');
    }
    const unitId = body.unitId?.trim() || auth.user.unitId;
    if (!unitId) throw new ForbiddenException('unitId is required');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 160 || containsControlCharacters(title)) {
      throw new BadRequestException('Document title must be 1-160 printable characters.');
    }
    if (!VAULT_CATEGORIES.includes(body.category)) {
      throw new BadRequestException('Document category is invalid.');
    }
    if (
      !file?.buffer ||
      file.size < 1 ||
      file.size > MAX_VAULT_FILE_BYTES ||
      file.buffer.length !== file.size
    ) {
      throw new BadRequestException('A PDF file no larger than 10 MB is required.');
    }
    const originalName = file.originalname
      .split(/[\\/]/)
      .pop()
      ?.split('')
      .filter((character) => !containsControlCharacters(character))
      .join('')
      .trim();
    if (
      !originalName ||
      originalName.length > 255 ||
      !originalName.toLowerCase().endsWith('.pdf') ||
      file.mimetype !== 'application/pdf' ||
      file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-'
    ) {
      throw new BadRequestException('Only valid PDF documents are accepted.');
    }
    await this.assertVaultUnitAccess(auth, unitId);
    if (this.masterPersistence) {
      await this.masterPersistence.findUnit(unitId);
    } else if (!this.storage.db.units.some((unit) => unit.id === unitId)) {
      throw new NotFoundException('Unit not found.');
    }
    await this.malwareScanner.assertClean(file.buffer);
    const documents = await this.listWorkflow<VaultDocument>(
      'VAULT_DOCUMENT',
      this.storage.db.vaultDocuments,
    );
    const existing = documents
      .filter((d) => d.unitId === unitId && d.title.toLowerCase() === title.toLowerCase())
      .sort((a, b) => b.version - a.version);

    const prev = existing[0];
    const doc: VaultDocument = {
      id: `DOC-${randomUUID()}`,
      unitId,
      category: body.category,
      title,
      fileName: originalName,
      mimeType: 'application/pdf',
      sizeKb: Math.ceil(file.size / 1024),
      version: prev ? prev.version + 1 : 1,
      previousVersionId: prev?.id,
      uploadedBy: auth.user.fullName,
      uploadedAt: new Date().toISOString(),
    };
    await this.vaultFileStorage.save(doc.id, file.buffer);
    try {
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('VAULT_DOCUMENT', doc);
      } else {
        this.storage.db.vaultDocuments.unshift(doc);
        this.storage.save();
      }
    } catch (error) {
      await this.vaultFileStorage.remove(doc.id);
      throw error;
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'VAULT_DOCUMENT_UPLOADED',
      entityType: 'VaultDocument',
      entityId: doc.id,
      summary: `Uploaded ${doc.title} v${doc.version} for ${unitId}`,
    });

    return doc;
  }

  async downloadVaultDocument(
    auth: AuthenticatedContext,
    documentId: string,
  ): Promise<{
    stream: Readable;
    fileName: string;
    size: number;
  }> {
    if (!this.vaultFileStorage) {
      throw new ServiceUnavailableException('Document storage is unavailable.');
    }
    const documents = await this.listVaultDocuments(auth);
    const document = documents.find((item) => item.id === documentId);
    if (!document) throw new NotFoundException('Vault document not found.');
    await this.assertVaultUnitAccess(auth, document.unitId);
    const file = await this.vaultFileStorage.open(document.id);
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'VAULT_DOCUMENT_DOWNLOADED',
      entityType: 'VaultDocument',
      entityId: document.id,
      summary: `Downloaded ${document.title} v${document.version} for ${document.unitId}`,
    });
    return { ...file, fileName: document.fileName };
  }

  // --- Notifications (NT-02) ---
  async listNotifications(auth: AuthenticatedContext) {
    const notifications = await this.listWorkflow(
      'NOTIFICATION',
      this.storage.db.notifications,
    );
    return notifications.filter((n) => {
      if (auth.effectiveRole === 'UNIT') return n.unitId === auth.user.unitId || !n.unitId;
      if (auth.effectiveRole === 'ASSOCIATE') {
        return !n.unitId || auth.authorisedUnitIds.includes(n.unitId);
      }
      return true;
    });
  }

  async markNotificationRead(id: string) {
    if (this.workflowPersistence) {
      return this.workflowPersistence.update<NotificationItem>('NOTIFICATION', id, (item) => {
        item.read = true;
      });
    }
    const n = this.storage.db.notifications.find((item) => item.id === id);
    if (n) {
      n.read = true;
      this.storage.save();
    }
    return n;
  }

  async markAllNotificationsRead(auth: AuthenticatedContext) {
    const items = await this.listNotifications(auth);
    let updated = 0;
    for (const item of items) {
      if (!item.read) {
        await this.markNotificationRead(item.id);
        updated += 1;
      }
    }
    return { updated };
  }

  // --- Dashboards & Reports (5.12) ---
  async getDashboard(auth: AuthenticatedContext) {
    const units = await this.listUnits(auth);
    const unitIds = new Set(units.map((u) => u.id));
    const [
      allReturns,
      allChallans,
      allDemands,
      allScrutiny,
      allDefaulters,
      allExceptions,
      allTickets,
      allEstates,
      allUnits,
    ] = await Promise.all([
      this.listWorkflow('PT_RETURN', this.storage.db.returns),
      this.listWorkflow('CHALLAN', this.storage.db.challans),
      this.listWorkflow('DEMAND', this.storage.db.demands),
      this.listWorkflow('SCRUTINY_CASE', this.storage.db.scrutinyCases),
      this.listWorkflow('DEFAULTER', this.storage.db.defaulters),
      this.listWorkflow('PAYMENT_EXCEPTION', this.storage.db.paymentExceptions),
      this.listWorkflow('HELPDESK_TICKET', this.storage.db.tickets),
      this.masterPersistence
        ? this.masterPersistence.listEstateMasters()
        : Promise.resolve(this.storage.db.estates),
      this.masterPersistence
        ? this.masterPersistence.listUnits()
        : Promise.resolve(this.storage.db.units),
    ]);
    const returns = allReturns.filter((r) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'ACCOUNTS_OFFICER', 'SYSTEM_ADMIN'].includes(
        auth.effectiveRole,
      )
        ? true
        : unitIds.has(r.unitId) || r.jurisdictionId === auth.user.jurisdictionId,
    );
    const challans = allChallans.filter((c) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'ACCOUNTS_OFFICER'].includes(auth.effectiveRole)
        ? true
        : unitIds.has(c.unitId),
    );
    const demands = allDemands.filter((d) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'ACCOUNTS_OFFICER'].includes(auth.effectiveRole)
        ? true
        : unitIds.has(d.unitId) || d.jurisdictionId === auth.user.jurisdictionId,
    );
    const scrutiny = allScrutiny.filter((s) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'APPELLATE_AUTHORITY'].includes(auth.effectiveRole)
        ? true
        : unitIds.has(s.unitId) || s.jurisdictionId === auth.user.jurisdictionId,
    );

    const totalCollected = challans
      .filter((c) => c.status === 'PAID')
      .reduce((sum, c) => sum + c.totalAmount, 0);
    const pendingChallanAmount = challans
      .filter((c) => c.status !== 'PAID')
      .reduce((sum, c) => sum + c.totalAmount, 0);
    const openDemandAmount = demands.reduce((sum, d) => sum + d.balanceAmount, 0);

    // Estate-wise collection summary for charts
    const estateBreakdown = allEstates.map((est) => {
      const estUnitIds = new Set(
        allUnits.filter((u) => u.estateId === est.id).map((u) => u.id),
      );
      const collected = allChallans
        .filter((c) => c.status === 'PAID' && estUnitIds.has(c.unitId))
        .reduce((s, c) => s + c.totalAmount, 0);
      const overdue = allDefaulters
        .filter((d) => d.status !== 'RESOLVED' && estUnitIds.has(d.unitId))
        .reduce((s, d) => s + d.estimatedDue, 0);
      return {
        estateCode: est.code,
        estateName: est.nameEn,
        unitCount: estUnitIds.size,
        collected,
        overdue,
      };
    });

    return {
      role: auth.effectiveRole,
      kpis: {
        activeUnits: units.filter((u) => u.status === 'ACTIVE').length,
        totalReturnsFiled: returns.filter((r) => r.periodLocked).length,
        pendingSignatoryReturns: returns.filter((r) => r.status === 'PENDING_SIGNATORY').length,
        totalCollected,
        pendingChallanAmount,
        openDemandAmount,
        activeScrutinyCases: scrutiny.filter((s) => s.status !== 'CLOSED').length,
        openExceptions: allExceptions.filter((e) => e.status === 'OPEN').length,
        openDefaulters: allDefaulters.filter((d) => d.status !== 'RESOLVED').length,
        openTickets: allTickets.filter((t) => t.status !== 'RESOLVED').length,
      },
      estateBreakdown,
    };
  }

  async generateReport(
    auth: AuthenticatedContext,
    query: { type: string; period?: string; estateId?: string },
  ) {
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REPORT_GENERATED',
      entityType: 'Report',
      entityId: query.type,
      summary: `Generated ${query.type} report (period: ${query.period ?? 'ALL'}, estate: ${query.estateId ?? 'ALL'})`,
    });

    const units = (await this.listUnits(auth)).filter(
      (u) => !query.estateId || u.estateId === query.estateId,
    );
    const unitIds = new Set(units.map((u) => u.id));
    const [challans, defaulters, returns] = await Promise.all([
      this.listWorkflow('CHALLAN', this.storage.db.challans),
      this.listWorkflow('DEFAULTER', this.storage.db.defaulters),
      this.listWorkflow('PT_RETURN', this.storage.db.returns),
    ]);

    if (query.type === 'COLLECTION') {
      return challans.filter(
        (c) => unitIds.has(c.unitId) && (!query.period || c.period === query.period),
      );
    }
    if (query.type === 'DEFAULTERS') {
      return defaulters.filter(
        (d) => unitIds.has(d.unitId) && (!query.period || d.period === query.period),
      );
    }
    if (query.type === 'AUDIT') {
      return this.audit.list();
    }
    return returns.filter(
      (r) => unitIds.has(r.unitId) && (!query.period || r.period === query.period),
    ).map((record) => ({
      ...record,
      employeeBreakdown: record.employeeBreakdown.map((employee) => ({
        ...employee,
        pan: maskPan(employee.pan, auth.effectiveRole),
      })),
    }));
  }

  // --- Config: Templates, Workflows, Audit Log, Helpdesk ---
  listTemplates() {
    return this.listWorkflow('TEMPLATE', this.storage.db.templates);
  }

  async updateTemplate(auth: AuthenticatedContext, id: string, body: Partial<TemplateConfig>) {
    if (auth.effectiveRole !== 'SYSTEM_ADMIN') {
      throw new ForbiddenException('Only System Admin may edit templates');
    }
    const templates = await this.listWorkflow('TEMPLATE', this.storage.db.templates);
    const tpl = templates.find((t) => t.id === id);
    if (!tpl) throw new NotFoundException('Template not found');
    Object.assign(tpl, body, { updatedBy: auth.user.id, updatedAt: new Date().toISOString() });
    if (this.workflowPersistence) await this.workflowPersistence.save('TEMPLATE', tpl);
    else this.storage.save();
    return tpl;
  }

  listWorkflows() {
    return this.listWorkflow('WORKFLOW_SLA', this.storage.db.workflows);
  }

  async updateWorkflow(auth: AuthenticatedContext, id: string, body: Partial<WorkflowSlaConfig>) {
    if (auth.effectiveRole !== 'SYSTEM_ADMIN') {
      throw new ForbiddenException('Only System Admin may edit workflow SLAs');
    }
    const workflows = await this.listWorkflow('WORKFLOW_SLA', this.storage.db.workflows);
    const wf = workflows.find((w) => w.id === id);
    if (!wf) throw new NotFoundException('Workflow not found');
    Object.assign(wf, body, { updatedBy: auth.user.id, updatedAt: new Date().toISOString() });
    if (this.workflowPersistence) await this.workflowPersistence.save('WORKFLOW_SLA', wf);
    else this.storage.save();
    return wf;
  }

  async listAuditLogs(auth: AuthenticatedContext) {
    const auditLogs = await this.audit.list();
    if (!['SYSTEM_ADMIN', 'LEADERSHIP_AUDITOR', 'GIDC_ADMIN_OFFICER'].includes(auth.effectiveRole)) {
      return auditLogs.filter((a) => a.actorId === auth.user.id);
    }
    return auditLogs;
  }

  async verifyAuditChain() {
    return this.audit.verifyChain();
  }

  // --- Helpdesk (AD-06) ---
  async listTickets(auth: AuthenticatedContext): Promise<HelpdeskTicket[]> {
    const tickets = await this.listWorkflow(
      'HELPDESK_TICKET',
      this.storage.db.tickets,
    );
    if (['HELPDESK', 'SYSTEM_ADMIN', 'GIDC_ADMIN_OFFICER'].includes(auth.effectiveRole)) {
      return tickets;
    }
    return tickets.filter(
      (t) => t.createdByUserId === auth.user.id || (auth.user.unitId && t.unitId === auth.user.unitId),
    );
  }

  async createTicket(
    auth: AuthenticatedContext,
    body: {
      category: HelpdeskTicket['category'];
      severity: HelpdeskTicket['severity'];
      subject: string;
      description: string;
    },
  ): Promise<HelpdeskTicket> {
    const tickets = await this.listWorkflow(
      'HELPDESK_TICKET',
      this.storage.db.tickets,
    );
    const ticket: HelpdeskTicket = {
      id: `TKT-${randomUUID()}`,
      ticketNo: `HD-2026-${String(tickets.length + 100).padStart(4, '0')}`,
      createdByUserId: auth.user.id,
      createdByName: auth.user.fullName,
      unitId: auth.user.unitId,
      category: body.category,
      severity: body.severity,
      subject: body.subject,
      description: body.description,
      status: 'OPEN',
      assignedAgentId: 'usr-helpdesk-1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('HELPDESK_TICKET', ticket);
    } else {
      this.storage.db.tickets.unshift(ticket);
      this.storage.save();
    }
    return ticket;
  }

  async updateTicket(
    auth: AuthenticatedContext,
    id: string,
    body: { status: HelpdeskTicket['status']; resolutionNotes: string },
  ) {
    if (!['HELPDESK', 'SYSTEM_ADMIN'].includes(auth.effectiveRole)) {
      throw new ForbiddenException('Only Helpdesk or System Admin may resolve tickets');
    }
    if (this.workflowPersistence) {
      return this.workflowPersistence.update<HelpdeskTicket>(
        'HELPDESK_TICKET',
        id,
        (ticket) => {
          ticket.status = body.status;
          ticket.resolutionNotes = body.resolutionNotes;
          ticket.updatedAt = new Date().toISOString();
        },
      );
    }
    const ticket = this.storage.db.tickets.find((t) => t.id === id);
    if (!ticket) throw new NotFoundException('Ticket not found');
    ticket.status = body.status;
    ticket.resolutionNotes = body.resolutionNotes;
    ticket.updatedAt = new Date().toISOString();
    this.storage.save();
    return ticket;
  }

  private assertGidcAdmin(auth: AuthenticatedContext) {
    if (!['GIDC_ADMIN_OFFICER', 'SYSTEM_ADMIN'].includes(auth.effectiveRole)) {
      throw new ForbiddenException(
        'Only GIDC Admin or System Admin may manage industrial units',
      );
    }
  }

  async getGidcAdminOverview(auth: AuthenticatedContext) {
    this.assertGidcAdmin(auth);
    const [units, employees, submissions, challans] = await Promise.all([
      this.masterPersistence
        ? this.masterPersistence.listUnits()
        : Promise.resolve(this.storage.db.units),
      this.empPersistence
        ? this.empPersistence.listEmployees()
        : Promise.resolve(this.storage.db.employees),
      this.listWorkflow<HrPtSubmissionRecord>(
        'HR_PT_SUBMISSION',
        this.storage.db.hrPtSubmissions,
      ),
      this.listWorkflow<ChallanRecord>('CHALLAN', this.storage.db.challans),
    ]);

    const unitNameMap = new Map(units.map((u) => [u.id, u.name]));
    const activeUnits = units.filter((u) => u.status === 'ACTIVE').length;
    const inactiveUnits = units.filter((u) => u.status !== 'ACTIVE').length;
    const totalRegisteredEmployees = employees.filter(
      (e) => e.status === 'ACTIVE',
    ).length;
    const totalPtCollected = challans
      .filter((c) => c.status === 'PAID')
      .reduce((sum, c) => sum + c.totalAmount, 0);
    const pendingPtFromChallans = challans
      .filter((c) => c.status !== 'PAID')
      .reduce((sum, c) => sum + c.totalAmount, 0);
    const pendingPtFromSubmissions = submissions
      .filter(
        (s) =>
          [
            'SUBMITTED',
            'UNDER_REVIEW',
            'APPROVED',
            'PAYMENT_PENDING',
            'PAYMENT_INITIATED',
            'PAYMENT_FAILED',
          ].includes(s.status) && !s.challanId,
      )
      .reduce((sum, s) => sum + s.totalPtLiability, 0);
    const pendingPtPayments = pendingPtFromChallans + pendingPtFromSubmissions;
    const totalPtLiability = totalPtCollected + pendingPtPayments;

    const recentRegistrations = [...units]
      .sort((a, b) =>
        (b.registrationDate ?? '').localeCompare(a.registrationDate ?? ''),
      )
      .slice(0, 8)
      .map((u) => ({
        id: u.id,
        gidcUnitId: u.gidcUnitId,
        name: u.name,
        estateId: u.estateId,
        plotNo: u.plotNo,
        registrationDate: u.registrationDate,
        status: u.status,
      }));

    const recentPaymentActivities = [...challans]
      .sort((a, b) =>
        (b.paidAt ?? b.createdAt).localeCompare(a.paidAt ?? a.createdAt),
      )
      .slice(0, 8)
      .map((c) => ({
        id: c.id,
        challanNo: c.challanNo,
        unitId: c.unitId,
        unitName: unitNameMap.get(c.unitId) ?? c.unitId,
        period: c.period,
        totalAmount: c.totalAmount,
        status: c.status,
        paymentMode: c.paymentMode,
        at: c.paidAt ?? c.createdAt,
      }));

    return {
      kpis: {
        totalUnits: units.length,
        activeUnits,
        inactiveUnits,
        totalRegisteredEmployees,
        totalPtLiability,
        totalPtCollected,
        pendingPtPayments,
      },
      recentRegistrations,
      recentPaymentActivities,
    };
  }

  async getGidcUnitDetail(auth: AuthenticatedContext, unitId: string) {
    this.assertGidcAdmin(auth);
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId)
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Industrial unit not found');

    const [users, employees, submissions, challans, auditLogs] =
      await Promise.all([
        this.authPersistence
          ? this.authPersistence.listUsers(unitId)
          : Promise.resolve(
              this.storage.db.users.filter((u) => u.unitId === unitId),
            ),
        this.empPersistence
          ? this.empPersistence.listEmployees([unitId])
          : Promise.resolve(
              this.storage.db.employees.filter((e) => e.unitId === unitId),
            ),
        this.listWorkflow<HrPtSubmissionRecord>(
          'HR_PT_SUBMISSION',
          this.storage.db.hrPtSubmissions,
        ),
        this.listWorkflow<ChallanRecord>('CHALLAN', this.storage.db.challans),
        this.audit.list(),
      ]);

    const unitAdmins = users
      .filter((u) => u.subRole === 'UNIT_ADMIN' || u.subRole === 'SIGNATORY')
      .map(sanitizeUser);
    const unitHistory = auditLogs
      .filter(
        (a) => a.entityId === unitId || a.summary.includes(unit.gidcUnitId),
      )
      .slice(0, 20);

    return {
      unit,
      unitAdmins,
      userCount: users.length,
      employeeCount: employees.length,
      submissionCount: submissions.filter((s) => s.unitId === unitId).length,
      paidTotal: challans
        .filter((c) => c.unitId === unitId && c.status === 'PAID')
        .reduce((sum, c) => sum + c.totalAmount, 0),
      history: unit.history?.length ? unit.history : unitHistory,
      auditEvents: unitHistory,
    };
  }

  async registerIndustrialUnit(
    auth: AuthenticatedContext,
    body: {
      name: string;
      gidcUnitId: string;
      estateId: string;
      plotNo: string;
      pan: string;
      gstNumber?: string;
      address: string;
      authorisedSignatoryName: string;
      authorisedSignatoryEmail: string;
      authorisedSignatoryMobile: string;
      registrationDate?: string;
      status?: UnitMaster['status'];
      constitution?: UnitMaster['constitution'];
      jurisdictionId?: string;
      registeredHeadcount?: number;
      bankAccountMasked?: string;
      ifsc?: string;
    },
  ): Promise<UnitMaster> {
    this.assertGidcAdmin(auth);
    const name = body.name?.trim() ?? '';
    const gidcUnitId = body.gidcUnitId?.trim().toUpperCase() ?? '';
    const estateId = body.estateId?.trim() ?? '';
    const plotNo = body.plotNo?.trim() ?? '';
    const pan = body.pan?.trim().toUpperCase() ?? '';
    const address = body.address?.trim() ?? '';
    const contactName = body.authorisedSignatoryName?.trim() ?? '';
    const email = body.authorisedSignatoryEmail?.trim().toLowerCase() ?? '';
    const mobile = body.authorisedSignatoryMobile?.trim() ?? '';
    const gstNumber = body.gstNumber?.trim().toUpperCase() || undefined;
    const status: UnitMaster['status'] = body.status ?? 'ACTIVE';
    const registrationDate =
      body.registrationDate?.trim() || new Date().toISOString().slice(0, 10);

    if (
      !name ||
      !gidcUnitId ||
      !estateId ||
      !plotNo ||
      !pan ||
      !address ||
      !contactName ||
      !email ||
      !mobile
    ) {
      throw new BadRequestException(
        'All required unit registration fields must be filled.',
      );
    }
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new BadRequestException(
        'Company PAN must follow the 10-character PAN format (e.g. ABCDE1234F).',
      );
    }
    if (
      gstNumber &&
      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstNumber)
    ) {
      throw new BadRequestException('Invalid 15-character GSTIN format.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException('Invalid official email address.');
    }
    if (!/^[0-9+\-\s]{8,15}$/.test(mobile)) {
      throw new BadRequestException('Invalid contact mobile number.');
    }

    const estates = this.masterPersistence
      ? await this.masterPersistence.listEstateMasters()
      : this.storage.db.estates;
    const jurisdictions = this.masterPersistence
      ? await this.masterPersistence.listJurisdictions()
      : this.storage.db.jurisdictions;
    const estate = estates.find(
      (e) =>
        e.id === estateId ||
        e.code.toUpperCase() === estateId.toUpperCase() ||
        e.nameEn.toLowerCase() === estateId.toLowerCase(),
    );
    const resolvedEstateId = estate?.id ?? estateId;
    const resolvedJurisdictionId =
      body.jurisdictionId ??
      estate?.jurisdictionId ??
      jurisdictions[0]?.id ??
      'JUR-AND';
    const jurisdiction = jurisdictions.find(
      (j) => j.id === resolvedJurisdictionId,
    );

    const newUnit: UnitMaster = {
      id: randomUUID(),
      gidcUnitId,
      name,
      estateId: resolvedEstateId,
      plotNo,
      jurisdictionId: resolvedJurisdictionId,
      pan,
      gstNumber,
      constitution: body.constitution ?? 'PRIVATE_LIMITED',
      registeredHeadcount: Number(body.registeredHeadcount ?? 0),
      address,
      bankAccountMasked: body.bankAccountMasked?.trim() || 'XXXX0000',
      ifsc: body.ifsc?.trim().toUpperCase() || 'SBIN0000001',
      authorisedSignatoryName: contactName,
      authorisedSignatoryMobile: mobile,
      authorisedSignatoryEmail: email,
      registrationDate,
      verifiedFirstLogin: true,
      status,
      history: [
        {
          at: new Date().toISOString(),
          by: auth.user.fullName,
          action: 'UNIT_REGISTERED',
          summary: `Industrial unit registered by GIDC Admin (${status})`,
        },
      ],
    };

    let saved: UnitMaster;
    if (this.authPersistence) {
      saved = await this.authPersistence.createGidcUnit(newUnit, {
        estateCode: estate?.code ?? resolvedEstateId,
        jurisdictionCode: jurisdiction?.code ?? resolvedJurisdictionId,
      });
    } else {
      const duplicate = this.storage.db.units.find(
        (u) =>
          u.gidcUnitId.toUpperCase() === gidcUnitId ||
          u.name.toLowerCase() === name.toLowerCase() ||
          u.pan.toUpperCase() === pan,
      );
      if (duplicate) {
        throw new ConflictException(
          'A unit with this GIDC Unit ID, name, or Company PAN already exists.',
        );
      }
      this.storage.db.units.push(newUnit);
      this.storage.save();
      saved = newUnit;
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'GIDC_UNIT_REGISTERED',
      entityType: 'UnitMaster',
      entityId: saved.id,
      summary: `GIDC Admin registered unit ${saved.name} (${saved.gidcUnitId}) with status ${saved.status}`,
    });
    return saved;
  }

  async updateIndustrialUnit(
    auth: AuthenticatedContext,
    unitId: string,
    body: Partial<{
      name: string;
      estateId: string;
      plotNo: string;
      pan: string;
      gstNumber: string;
      address: string;
      authorisedSignatoryName: string;
      authorisedSignatoryEmail: string;
      authorisedSignatoryMobile: string;
      registrationDate: string;
      status: UnitMaster['status'];
      constitution: UnitMaster['constitution'];
    }>,
  ): Promise<UnitMaster> {
    this.assertGidcAdmin(auth);
    const existing = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId)
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!existing) throw new NotFoundException('Industrial unit not found');

    const pan = (body.pan ?? existing.pan).trim().toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new BadRequestException('Invalid Company PAN format.');
    }
    const email = (
      body.authorisedSignatoryEmail ?? existing.authorisedSignatoryEmail
    )
      .trim()
      .toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException('Invalid official email address.');
    }
    const mobile = (
      body.authorisedSignatoryMobile ?? existing.authorisedSignatoryMobile
    ).trim();
    if (!/^[0-9+\-\s]{8,15}$/.test(mobile)) {
      throw new BadRequestException('Invalid contact mobile number.');
    }
    const gstNumber =
      body.gstNumber !== undefined
        ? body.gstNumber.trim().toUpperCase() || undefined
        : existing.gstNumber;
    if (
      gstNumber &&
      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstNumber)
    ) {
      throw new BadRequestException('Invalid 15-character GSTIN format.');
    }

    const updated: UnitMaster = {
      ...existing,
      ...(body.name !== undefined ? { name: body.name.trim() } : {}),
      ...(body.estateId !== undefined
        ? { estateId: body.estateId.trim() }
        : {}),
      ...(body.plotNo !== undefined ? { plotNo: body.plotNo.trim() } : {}),
      pan,
      gstNumber,
      ...(body.address !== undefined ? { address: body.address.trim() } : {}),
      ...(body.authorisedSignatoryName !== undefined
        ? { authorisedSignatoryName: body.authorisedSignatoryName.trim() }
        : {}),
      authorisedSignatoryEmail: email,
      authorisedSignatoryMobile: mobile,
      ...(body.registrationDate !== undefined
        ? { registrationDate: body.registrationDate.trim() }
        : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.constitution !== undefined
        ? { constitution: body.constitution }
        : {}),
      history: [
        {
          at: new Date().toISOString(),
          by: auth.user.fullName,
          action:
            body.status && body.status !== existing.status
              ? 'UNIT_STATUS_CHANGED'
              : 'UNIT_UPDATED',
          summary:
            body.status && body.status !== existing.status
              ? `Unit status changed ${existing.status} -> ${body.status}`
              : 'Unit profile updated by GIDC Admin',
        },
        ...(existing.history ?? []),
      ],
    };

    const estates = this.masterPersistence
      ? await this.masterPersistence.listEstateMasters()
      : this.storage.db.estates;
    const jurisdictions = this.masterPersistence
      ? await this.masterPersistence.listJurisdictions()
      : this.storage.db.jurisdictions;
    const estate = estates.find((e) => e.id === updated.estateId);
    const jurisdiction = jurisdictions.find(
      (j) => j.id === updated.jurisdictionId,
    );

    const saved = this.authPersistence
      ? await this.authPersistence.updateGidcUnit(unitId, updated, {
          estateCode: estate?.code ?? updated.estateId,
          jurisdictionCode: jurisdiction?.code ?? updated.jurisdictionId,
        })
      : (() => {
          const idx = this.storage.db.units.findIndex((u) => u.id === unitId);
          this.storage.db.units[idx] = updated;
          this.storage.save();
          return updated;
        })();

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action:
        body.status && body.status !== existing.status
          ? 'GIDC_UNIT_STATUS_CHANGED'
          : 'GIDC_UNIT_UPDATED',
      entityType: 'UnitMaster',
      entityId: unitId,
      summary: `GIDC Admin updated unit ${saved.name} (${saved.gidcUnitId}, status=${saved.status})`,
    });
    return saved;
  }

  async createUnitAdminAccount(
    auth: AuthenticatedContext,
    unitId: string,
    body: {
      fullName: string;
      email: string;
      mobile: string;
      username: string;
      password?: string;
      designation?: string;
    },
  ) {
    this.assertGidcAdmin(auth);
    if (this.authPersistence) {
      const created = await this.authPersistence.createUnitAdminForUnit(
        auth.user,
        unitId,
        body,
      );
      await this.audit.log({
        actorId: auth.user.id,
        actorName: auth.user.fullName,
        actorRole: auth.user.role,
        action: 'UNIT_ADMIN_CREATED',
        entityType: 'UserAccount',
        entityId: created.user.id,
        summary: `Created Unit Admin ${created.user.username} for unit ${unitId}`,
      });
      return {
        ...sanitizeUser(created.user),
        ...(created.credentialSetupToken
          ? { credentialSetupToken: created.credentialSetupToken }
          : {}),
        ...(created.expiresAt
          ? { credentialSetupExpiresAt: created.expiresAt.toISOString() }
          : {}),
      };
    }

    const unit = this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Industrial unit not found');
    const username = body.username.trim();
    const email = body.email.trim().toLowerCase();
    if (
      this.storage.db.users.some(
        (u) =>
          u.username.toLowerCase() === username.toLowerCase() ||
          u.email.toLowerCase() === email,
      )
    ) {
      throw new ConflictException('Username or email is already registered.');
    }
    const password = body.password?.trim() || 'Password@123';
    if (password.length < 8) {
      throw new BadRequestException(
        'Initial password must be at least 8 characters.',
      );
    }
    const user: UserAccount = {
      id: `usr-ua-${Date.now()}`,
      username,
      password: await hashPasswordScrypt(password),
      fullName: body.fullName.trim(),
      role: 'UNIT',
      subRole: 'UNIT_ADMIN',
      department: 'ADMIN',
      unitPermissions: DEFAULT_UNIT_PERMISSIONS.UNIT_ADMIN,
      unitId,
      email,
      mobile: body.mobile.trim(),
      designation: body.designation?.trim() || 'Unit Administrator',
      active: true,
      locked: false,
      failedAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.storage.db.users.push(user);
    this.storage.save();
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'UNIT_ADMIN_CREATED',
      entityType: 'UserAccount',
      entityId: user.id,
      summary: `Created Unit Admin ${user.username} for unit ${unitId}`,
    });
    return sanitizeUser(user);
  }

  async getUnitAdminOverview(auth: AuthenticatedContext) {
    if (auth.effectiveRole !== 'UNIT' || !auth.user.unitId) {
      throw new ForbiddenException(
        'Only Unit users can view Unit Admin overview',
      );
    }
    if (
      !hasUnitPermission(auth.user, 'UNIT_REPORTS_VIEW') &&
      !hasUnitPermission(auth.user, 'UNIT_USERS_MANAGE')
    ) {
      throw new ForbiddenException('Missing unit overview permission');
    }
    const unitId = auth.user.unitId;
    const [unit, employees, submissions, challans, users, auditLogs] =
      await Promise.all([
        this.masterPersistence
          ? this.masterPersistence.findUnit(unitId)
          : Promise.resolve(this.storage.db.units.find((u) => u.id === unitId)),
        this.empPersistence
          ? this.empPersistence.listEmployees([unitId])
          : Promise.resolve(
              this.storage.db.employees.filter((e) => e.unitId === unitId),
            ),
        this.listWorkflow<HrPtSubmissionRecord>(
          'HR_PT_SUBMISSION',
          this.storage.db.hrPtSubmissions,
        ),
        this.listWorkflow<ChallanRecord>('CHALLAN', this.storage.db.challans),
        this.authPersistence
          ? this.authPersistence.listUsers(unitId)
          : Promise.resolve(
              this.storage.db.users.filter((u) => u.unitId === unitId),
            ),
        this.audit.list(),
      ]);

    const activeEmployees = employees.filter((e) => e.status === 'ACTIVE');
    const inactiveEmployees = employees.filter((e) => e.status !== 'ACTIVE');
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const newlyJoinedEmployees = employees.filter(
      (e) => e.joiningDate >= sixtyDaysAgo,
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
    const unitSubmissions = submissions.filter((s) => s.unitId === unitId);
    const latestSubmission = [...unitSubmissions].sort((a, b) =>
      (b.updatedAt ?? b.preparedAt).localeCompare(a.updatedAt ?? a.preparedAt),
    )[0];
    const totalMonthlyPtLiability = latestSubmission?.totalPtLiability ?? 0;
    const ptPendingForAccounts = unitSubmissions
      .filter((s) =>
        [
          'PENDING_UNIT_ADMIN',
          'SUBMITTED',
          'UNDER_REVIEW',
          'APPROVED',
          'PAYMENT_PENDING',
          'PAYMENT_INITIATED',
          'PAYMENT_FAILED',
        ].includes(s.status),
      )
      .reduce((sum, s) => sum + s.totalPtLiability, 0);
    const unitChallans = challans.filter((c) => c.unitId === unitId);
    const ptPaid = unitChallans
      .filter((c) => c.status === 'PAID')
      .reduce((sum, c) => sum + c.totalAmount, 0);
    const failedTransactions = unitChallans.filter((c) => c.status === 'FAILED').length;
    const pendingHrSubmissions = unitSubmissions.filter((s) =>
      ['DRAFT', 'CALCULATED', 'REJECTED', 'PENDING_UNIT_ADMIN'].includes(s.status),
    ).length;

    const hrUsers = users.filter((u) => u.department === 'HR' || ['HR_ADMIN', 'HR_EXECUTIVE', 'HR_VIEWER', 'PAYROLL_HR'].includes(u.subRole ?? ''));
    const accountsUsers = users.filter((u) => u.department === 'ACCOUNTS' || ['ACCOUNTS_ADMIN', 'ACCOUNTS_EXECUTIVE', 'ACCOUNTS_VIEWER', 'ACCOUNTS'].includes(u.subRole ?? ''));

    const unitUserIds = new Set(users.map((u) => u.id));
    const recentActivities = auditLogs
      .filter((a) => unitUserIds.has(a.actorId) || a.entityId === unitId)
      .slice(0, 15);

    return {
      unit,
      kpis: {
        totalEmployees: employees.length,
        activeEmployees: activeEmployees.length,
        inactiveEmployees: inactiveEmployees.length,
        totalMonthlySalary,
        totalMonthlyPtLiability,
        ptPendingForAccounts,
        ptPaid,
        pendingHrSubmissions,
        totalInternalUsers: users.length,
      },
      employeeOverview: {
        totalEmployees: employees.length,
        activeEmployees: activeEmployees.length,
        inactiveEmployees: inactiveEmployees.length,
        newlyJoinedEmployees,
      },
      hrOverview: {
        ptCalculated: unitSubmissions.filter((s) => s.status !== 'REVISED').length,
        statementsGenerated: unitSubmissions.length,
        statementsSubmitted: unitSubmissions.filter((s) =>
          !['DRAFT', 'CALCULATED', 'REVISED'].includes(s.status),
        ).length,
        pendingStatements: pendingHrSubmissions,
      },
      accountsOverview: {
        ptPendingForPayment: ptPendingForAccounts,
        ptApproved: unitSubmissions
          .filter((s) => ['APPROVED', 'PAYMENT_PENDING', 'PAYMENT_INITIATED', 'PAID'].includes(s.status))
          .reduce((sum, s) => sum + s.totalPtLiability, 0),
        ptPaid,
        failedTransactions,
      },
      userOverview: {
        totalHrUsers: hrUsers.length,
        totalAccountsUsers: accountsUsers.length,
        activeUsers: users.filter((u) => u.active).length,
        inactiveUsers: users.filter((u) => !u.active).length,
      },
      recentActivities,
    };
  }

  async getUnitSettings(auth: AuthenticatedContext) {
    if (auth.effectiveRole !== 'UNIT' || !auth.user.unitId) {
      throw new ForbiddenException('Only Unit users can access unit workflow settings');
    }
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(auth.user.unitId)
      : this.storage.db.units.find((u) => u.id === auth.user.unitId);
    if (!unit) throw new NotFoundException('Industrial unit not found');
    return {
      unitId: unit.id,
      unitName: unit.name,
      gidcUnitId: unit.gidcUnitId,
      requireUnitAdminApproval: unit.requireUnitAdminApproval ?? false,
      filingFrequency: unit.filingFrequency ?? 'MONTHLY',
    };
  }

  async updateUnitSettings(
    auth: AuthenticatedContext,
    body: {
      requireUnitAdminApproval?: boolean;
      filingFrequency?: UnitMaster['filingFrequency'];
    },
  ) {
    if (auth.effectiveRole !== 'UNIT' || !auth.user.unitId) {
      throw new ForbiddenException('Only Unit Admin can update unit workflow settings');
    }
    if (
      !hasUnitPermission(auth.user, 'UNIT_ROLES_MANAGE') &&
      !hasUnitPermission(auth.user, 'UNIT_USERS_MANAGE')
    ) {
      throw new ForbiddenException('Missing Unit Admin permission to update settings');
    }
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(auth.user.unitId)
      : this.storage.db.units.find((u) => u.id === auth.user.unitId);
    if (!unit) throw new NotFoundException('Industrial unit not found');

    if (body.requireUnitAdminApproval !== undefined) {
      unit.requireUnitAdminApproval = Boolean(body.requireUnitAdminApproval);
    }
    if (body.filingFrequency !== undefined) {
      unit.filingFrequency = body.filingFrequency;
    }

    if (this.masterPersistence) {
      await this.masterPersistence.saveUnit(unit);
    } else {
      this.storage.save();
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'UNIT_WORKFLOW_SETTINGS_UPDATED',
      entityType: 'UnitMaster',
      entityId: unit.id,
      summary: `Updated settings for ${unit.name}: requireUnitAdminApproval=${unit.requireUnitAdminApproval}, filingFrequency=${unit.filingFrequency}`,
    });
    return {
      unitId: unit.id,
      requireUnitAdminApproval: unit.requireUnitAdminApproval ?? false,
      filingFrequency: unit.filingFrequency ?? 'MONTHLY',
    };
  }
}
