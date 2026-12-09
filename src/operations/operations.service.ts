import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { maskPan } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type { HelpdeskTicket, TemplateConfig, VaultDocument, WorkflowSlaConfig } from '../common/types.js';

@Injectable()
export class OperationsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  // --- Public & Master Lists ---
  getPublicReferenceData() {
    return {
      estates: this.storage.db.estates,
      jurisdictions: this.storage.db.jurisdictions,
      forms: [
        { code: 'FORM-1', nameEn: 'Form 1 — PTRC Employer Registration', nameGu: 'ફોર્મ ૧ — PTRC નોંધણી' },
        { code: 'FORM-2', nameEn: 'Form 2 — PTEC Enrolment Certificate', nameGu: 'ફોર્મ ૨ — PTEC નામાંકન' },
        { code: 'FORM-5', nameEn: 'Form 5 — Monthly / Annual PT Return', nameGu: 'ફોર્મ ૫ — માસિક/વાર્ષિક PT રિટર્ન' },
        { code: 'CHALLAN-PT', nameEn: 'Challan 0028-00-107-01 — Treasury GRAS Payment', nameGu: 'ચલણ 0028-00-107-01 — GRAS ચુકવણી' },
      ],
    };
  }

  listUnits(auth: AuthenticatedContext) {
    let units = this.storage.db.units;
    if (auth.effectiveRole === 'UNIT') {
      units = units.filter((u) => u.id === auth.user.unitId);
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      units = units.filter((u) => auth.authorisedUnitIds.includes(u.id));
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      units = units.filter((u) => u.jurisdictionId === auth.user.jurisdictionId);
    }
    return units.map((u) => ({
      ...u,
      pan: maskPan(u.pan, auth.effectiveRole),
      creditBalance:
        this.storage.db.unitLedgers.find((l) => l.unitId === u.id)?.creditBalance ?? 0,
    }));
  }

  addEstate(
    auth: AuthenticatedContext,
    body: { code: string; nameEn: string; nameGu: string; region: string; jurisdictionId: string; district: string },
  ) {
    if (auth.effectiveRole !== 'SYSTEM_ADMIN') {
      throw new ForbiddenException('Only System Admin may modify estate masters');
    }
    const est = { id: `EST-${Date.now()}`, ...body };
    this.storage.db.estates.push(est);
    this.storage.save();
    this.audit.log({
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
  listVaultDocuments(auth: AuthenticatedContext, unitIdFilter?: string): VaultDocument[] {
    let docs = this.storage.db.vaultDocuments;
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

  uploadVaultDocument(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      category: VaultDocument['category'];
      title: string;
      fileName: string;
      mimeType: string;
      sizeKb: number;
    },
  ): VaultDocument {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new ForbiddenException('unitId is required');
    const existing = this.storage.db.vaultDocuments
      .filter((d) => d.unitId === unitId && d.title.toLowerCase() === body.title.trim().toLowerCase())
      .sort((a, b) => b.version - a.version);

    const prev = existing[0];
    const doc: VaultDocument = {
      id: `DOC-${Date.now()}`,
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
    this.storage.db.vaultDocuments.unshift(doc);
    this.storage.save();

    this.audit.log({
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
  listNotifications(auth: AuthenticatedContext) {
    return this.storage.db.notifications.filter((n) => {
      if (auth.effectiveRole === 'UNIT') return n.unitId === auth.user.unitId || !n.unitId;
      if (auth.effectiveRole === 'ASSOCIATE') {
        return !n.unitId || auth.authorisedUnitIds.includes(n.unitId);
      }
      return true;
    });
  }

  markNotificationRead(id: string) {
    const n = this.storage.db.notifications.find((item) => item.id === id);
    if (n) {
      n.read = true;
      this.storage.save();
    }
    return n;
  }

  // --- Dashboards & Reports (5.12) ---
  getDashboard(auth: AuthenticatedContext) {
    const units = this.listUnits(auth);
    const unitIds = new Set(units.map((u) => u.id));
    const returns = this.storage.db.returns.filter((r) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'ACCOUNTS_OFFICER', 'SYSTEM_ADMIN'].includes(
        auth.effectiveRole,
      )
        ? true
        : unitIds.has(r.unitId) || r.jurisdictionId === auth.user.jurisdictionId,
    );
    const challans = this.storage.db.challans.filter((c) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'ACCOUNTS_OFFICER'].includes(auth.effectiveRole)
        ? true
        : unitIds.has(c.unitId),
    );
    const demands = this.storage.db.demands.filter((d) =>
      ['GIDC_ADMIN_OFFICER', 'LEADERSHIP_AUDITOR', 'ACCOUNTS_OFFICER'].includes(auth.effectiveRole)
        ? true
        : unitIds.has(d.unitId) || d.jurisdictionId === auth.user.jurisdictionId,
    );
    const scrutiny = this.storage.db.scrutinyCases.filter((s) =>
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
    const estateBreakdown = this.storage.db.estates.map((est) => {
      const estUnitIds = new Set(
        this.storage.db.units.filter((u) => u.estateId === est.id).map((u) => u.id),
      );
      const collected = this.storage.db.challans
        .filter((c) => c.status === 'PAID' && estUnitIds.has(c.unitId))
        .reduce((s, c) => s + c.totalAmount, 0);
      const overdue = this.storage.db.defaulters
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
        openExceptions: this.storage.db.paymentExceptions.filter((e) => e.status === 'OPEN').length,
        openDefaulters: this.storage.db.defaulters.filter((d) => d.status !== 'RESOLVED').length,
        openTickets: this.storage.db.tickets.filter((t) => t.status !== 'RESOLVED').length,
      },
      estateBreakdown,
    };
  }

  generateReport(
    auth: AuthenticatedContext,
    query: { type: string; period?: string; estateId?: string },
  ) {
    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REPORT_GENERATED',
      entityType: 'Report',
      entityId: query.type,
      summary: `Generated ${query.type} report (period: ${query.period ?? 'ALL'}, estate: ${query.estateId ?? 'ALL'})`,
    });

    const units = this.listUnits(auth).filter((u) => !query.estateId || u.estateId === query.estateId);
    const unitIds = new Set(units.map((u) => u.id));

    if (query.type === 'COLLECTION') {
      return this.storage.db.challans.filter(
        (c) => unitIds.has(c.unitId) && (!query.period || c.period === query.period),
      );
    }
    if (query.type === 'DEFAULTERS') {
      return this.storage.db.defaulters.filter(
        (d) => unitIds.has(d.unitId) && (!query.period || d.period === query.period),
      );
    }
    if (query.type === 'AUDIT') {
      return this.storage.db.auditLogs;
    }
    return this.storage.db.returns.filter(
      (r) => unitIds.has(r.unitId) && (!query.period || r.period === query.period),
    );
  }

  // --- Config: Templates, Workflows, Audit Log, Helpdesk ---
  listTemplates() {
    return this.storage.db.templates;
  }

  updateTemplate(auth: AuthenticatedContext, id: string, body: Partial<TemplateConfig>) {
    if (auth.effectiveRole !== 'SYSTEM_ADMIN') {
      throw new ForbiddenException('Only System Admin may edit templates');
    }
    const tpl = this.storage.db.templates.find((t) => t.id === id);
    if (!tpl) throw new NotFoundException('Template not found');
    Object.assign(tpl, body, { updatedBy: auth.user.id, updatedAt: new Date().toISOString() });
    this.storage.save();
    return tpl;
  }

  listWorkflows() {
    return this.storage.db.workflows;
  }

  updateWorkflow(auth: AuthenticatedContext, id: string, body: Partial<WorkflowSlaConfig>) {
    if (auth.effectiveRole !== 'SYSTEM_ADMIN') {
      throw new ForbiddenException('Only System Admin may edit workflow SLAs');
    }
    const wf = this.storage.db.workflows.find((w) => w.id === id);
    if (!wf) throw new NotFoundException('Workflow not found');
    Object.assign(wf, body, { updatedBy: auth.user.id, updatedAt: new Date().toISOString() });
    this.storage.save();
    return wf;
  }

  listAuditLogs(auth: AuthenticatedContext) {
    if (!['SYSTEM_ADMIN', 'LEADERSHIP_AUDITOR', 'GIDC_ADMIN_OFFICER'].includes(auth.effectiveRole)) {
      return this.storage.db.auditLogs.filter((a) => a.actorId === auth.user.id);
    }
    return this.storage.db.auditLogs;
  }

  verifyAuditChain() {
    return this.audit.verifyChain();
  }

  // --- Helpdesk (AD-06) ---
  listTickets(auth: AuthenticatedContext): HelpdeskTicket[] {
    if (['HELPDESK', 'SYSTEM_ADMIN', 'GIDC_ADMIN_OFFICER'].includes(auth.effectiveRole)) {
      return this.storage.db.tickets;
    }
    return this.storage.db.tickets.filter(
      (t) => t.createdByUserId === auth.user.id || (auth.user.unitId && t.unitId === auth.user.unitId),
    );
  }

  createTicket(
    auth: AuthenticatedContext,
    body: {
      category: HelpdeskTicket['category'];
      severity: HelpdeskTicket['severity'];
      subject: string;
      description: string;
    },
  ): HelpdeskTicket {
    const ticket: HelpdeskTicket = {
      id: `TKT-${Date.now()}`,
      ticketNo: `HD-2026-${String(this.storage.db.tickets.length + 100).padStart(4, '0')}`,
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
    this.storage.db.tickets.unshift(ticket);
    this.storage.save();
    return ticket;
  }

  updateTicket(
    auth: AuthenticatedContext,
    id: string,
    body: { status: HelpdeskTicket['status']; resolutionNotes: string },
  ) {
    if (!['HELPDESK', 'SYSTEM_ADMIN'].includes(auth.effectiveRole)) {
      throw new ForbiddenException('Only Helpdesk or System Admin may resolve tickets');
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
