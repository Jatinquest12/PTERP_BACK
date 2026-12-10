import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { maskPan } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  HelpdeskTicket,
  NotificationItem,
  TemplateConfig,
  VaultDocument,
  WorkflowSlaConfig,
} from '../common/types.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { UnitLedgerPersistenceService } from '../database/unit-ledger-persistence.service.js';
import {
  WorkflowPersistenceService,
  type WorkflowEntityType,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';

@Injectable()
export class OperationsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly masterPersistence?: GidcMasterPersistenceService,
    private readonly ledgerPersistence?: UnitLedgerPersistenceService,
    private readonly workflowPersistence?: WorkflowPersistenceService,
  ) {}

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
    }
    if (unitIdFilter) {
      docs = docs.filter((d) => d.unitId === unitIdFilter);
    }
    return docs;
  }

  async uploadVaultDocument(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      category: VaultDocument['category'];
      title: string;
      fileName: string;
      mimeType: string;
      sizeKb: number;
    },
  ): Promise<VaultDocument> {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new ForbiddenException('unitId is required');
    const documents = await this.listWorkflow<VaultDocument>(
      'VAULT_DOCUMENT',
      this.storage.db.vaultDocuments,
    );
    const existing = documents
      .filter((d) => d.unitId === unitId && d.title.toLowerCase() === body.title.trim().toLowerCase())
      .sort((a, b) => b.version - a.version);

    const prev = existing[0];
    const doc: VaultDocument = {
      id: `DOC-${randomUUID()}`,
      unitId,
      category: body.category,
      title: body.title.trim(),
      fileName: body.fileName.trim(),
      mimeType: body.mimeType,
      sizeKb: body.sizeKb,
      version: prev ? prev.version + 1 : 1,
      previousVersionId: prev?.id,
      uploadedBy: auth.user.fullName,
      uploadedAt: new Date().toISOString(),
    };
    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('VAULT_DOCUMENT', doc);
    } else {
      this.storage.db.vaultDocuments.unshift(doc);
      this.storage.save();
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
      return this.storage.db.auditLogs;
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
}
