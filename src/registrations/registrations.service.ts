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
import { StorageService } from '../common/storage.service.js';
import type {
  CertificateRecord,
  DemandRecord,
  PtReturnRecord,
  RegistrationApplication,
} from '../common/types.js';
import { RegistrationPersistenceService } from './registration-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { WorkflowPersistenceService } from '../database/workflow-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';

@Injectable()
export class RegistrationsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly persistence: RegistrationPersistenceService,
    private readonly masterPersistence?: GidcMasterPersistenceService,
    @Optional() private readonly workflowPersistence?: WorkflowPersistenceService,
  ) {
    assertProductionDependencies('RegistrationsService', {
      persistence,
      masterPersistence,
      workflowPersistence,
    });
  }

  async listApplications(auth: AuthenticatedContext): Promise<RegistrationApplication[]> {
    let unitIds: string[] | undefined;
    if (auth.effectiveRole === 'UNIT') {
      unitIds = auth.user.unitId ? [auth.user.unitId] : [];
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      unitIds = auth.authorisedUnitIds;
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      const delegatedJurisdictions = this.storage.db.officerDelegations
        .filter((d) => auth.delegatedFromUserIds.includes(d.fromUserId))
        .map((d) => d.jurisdictionId);
      const jurisdictionIds = [
        ...new Set([auth.user.jurisdictionId, ...delegatedJurisdictions].filter((id): id is string => Boolean(id))),
      ];
      const all = await this.persistence.listApplications();
      return all.filter((application) => jurisdictionIds.includes(application.jurisdictionId));
    }
    return this.persistence.listApplications(unitIds);
  }

  async trackPublicByApplicationNo(applicationNo: string) {
    const app = await this.persistence.findApplicationByNo(applicationNo);
    if (!app) {
      throw new NotFoundException(`Application ${applicationNo} not found`);
    }
    return {
      applicationNo: app.applicationNo,
      type: app.type,
      unitName: app.unitName,
      status: app.status,
      slaDeadline: app.slaDeadline,
      certificateNo: app.certificateNo,
      qrCodeToken: app.qrCodeToken,
      timeline: app.timeline,
      createdAt: app.createdAt,
    };
  }

  async verifyPublicCertificate(code: string) {
    const cert = await this.persistence.findPublicCertificate(code);
    if (!cert) {
      throw new NotFoundException(`No valid certificate, acknowledgement, or receipt found for ${code}`);
    }
    return {
      verified: cert.status === 'VALID' && cert.simulationStatus !== 'SIMULATED',
      certificate: {
        ...cert,
        payloadSummary: `${cert.type} record for ${cert.unitName}`,
      },
      verifiedAt: new Date().toISOString(),
    };
  }

  async listCertificates(auth: AuthenticatedContext): Promise<CertificateRecord[]> {
    let unitIds: string[] | undefined;
    if (auth.effectiveRole === 'UNIT') {
      unitIds = auth.user.unitId ? [auth.user.unitId] : [];
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      unitIds = auth.authorisedUnitIds;
    }
    return this.persistence.listCertificates(unitIds);
  }

  async submitApplication(
    auth: AuthenticatedContext,
    body: {
      type: RegistrationApplication['type'];
      unitId?: string;
      unitName: string;
      pan: string;
      constitution: string;
      estateId: string;
      address: string;
      headcount: number;
      bankAccount: string;
      ifsc: string;
      signatoryName: string;
      documents: Array<{ docType: string; fileName: string; fileSizeKb: number; mimeType: string }>;
    },
  ): Promise<RegistrationApplication> {
    const targetUnitId = body.unitId ?? auth.user.unitId ?? `UNIT-NEW-${Date.now()}`;
    if (auth.effectiveRole === 'UNIT' && auth.user.unitId && targetUnitId !== auth.user.unitId) {
      throw new ForbiddenException('Units can only submit applications for their own unit');
    }
    if (auth.effectiveRole === 'ASSOCIATE' && !auth.authorisedUnitIds.includes(targetUnitId)) {
      throw new ForbiddenException('Associate is not authorised for this unit');
    }

    // RG-03: Validate uploaded document types and sizes (<= 5120 KB, PDF/JPEG/PNG)
    const allowedMimes = ['application/pdf', 'image/png', 'image/jpeg'];
    for (const doc of body.documents) {
      if (!allowedMimes.includes(doc.mimeType)) {
        throw new BadRequestException(`Unsupported file type ${doc.mimeType} for ${doc.fileName}`);
      }
      if (doc.fileSizeKb <= 0 || doc.fileSizeKb > 5120) {
        throw new BadRequestException(`File ${doc.fileName} exceeds 5 MB limit or is empty`);
      }
    }

    const estate = this.masterPersistence
      ? await this.masterPersistence.findEstate(body.estateId)
      : this.storage.db.estates.find((e) => e.id === body.estateId) ??
        this.storage.db.estates[0];
    if (!estate) throw new NotFoundException('Estate master data is unavailable.');
    const normPan = body.pan.trim().toUpperCase();

    // RG-04: Block duplicate active PTRC/PTEC applications with same PAN
    if (body.type === 'PTRC' || body.type === 'PTEC') {
      const existingActive = await this.persistence.findActiveDuplicatePan(
        normPan,
        body.type,
        targetUnitId,
      );
      if (existingActive) {
        throw new BadRequestException(
          `Duplicate ${body.type} registration blocked for this PAN (existing application ${existingActive.applicationNo})`,
        );
      }
    }

    // RG-08: Surrender/cancellation checks pending returns and open dues
    if (body.type === 'SURRENDER') {
      const returns = this.workflowPersistence
        ? await this.workflowPersistence.list<PtReturnRecord>('PT_RETURN')
        : this.storage.db.returns;
      const demands = this.workflowPersistence
        ? await this.workflowPersistence.list<DemandRecord>('DEMAND')
        : this.storage.db.demands;
      const pendingReturns = returns.filter(
        (r) => r.unitId === targetUnitId && !['CLOSED', 'FILED_PAID'].includes(r.status),
      );
      const openDemands = demands.filter(
        (d) => d.unitId === targetUnitId && d.balanceAmount > 0 && d.status !== 'CANCELLED',
      );
      if (pendingReturns.length > 0 || openDemands.length > 0) {
        throw new BadRequestException(
          `Cannot apply for surrender: ${pendingReturns.length} pending return(s) and ${openDemands.length} open demand(s) must be cleared first.`,
        );
      }
    }

    const jurisdiction = this.masterPersistence
      ? await this.masterPersistence.findJurisdiction(estate.jurisdictionId)
      : this.storage.db.jurisdictions.find(
          (j) => j.id === estate.jurisdictionId,
        ) ?? this.storage.db.jurisdictions[0];
    if (!jurisdiction) {
      throw new NotFoundException('Jurisdiction master data is unavailable.');
    }

    const appNo = `APP-${body.type}-${new Date().getUTCFullYear()}-${randomUUID()}`;
    const slaDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const record: RegistrationApplication = {
      id: `REG-${randomUUID()}`,
      applicationNo: appNo,
      type: body.type,
      unitId: targetUnitId,
      unitName: body.unitName.trim(),
      applicantName: auth.user.fullName,
      pan: normPan,
      constitution: body.constitution,
      estateId: estate.id,
      jurisdictionId: jurisdiction.id,
      address: body.address.trim(),
      headcount: body.headcount,
      bankAccount: body.bankAccount,
      ifsc: body.ifsc.toUpperCase(),
      signatoryName: body.signatoryName.trim(),
      documents: body.documents.map((d) => ({ ...d, uploadedAt: new Date().toISOString() })),
      status: 'SUBMITTED',
      slaDeadline: slaDate,
      assignedOfficerId: jurisdiction.officerUserIds[0],
      preparedBy: auth.user.id,
      timeline: [
        {
          at: new Date().toISOString(),
          actorId: auth.user.id,
          actorName: auth.user.fullName,
          action: 'SUBMITTED',
          note: `${body.type} application submitted with ${body.documents.length} verified checklist document(s)`,
        },
      ],
      createdAt: new Date().toISOString(),
    };

    const persistedRecord = await this.persistence.saveApplication(record);

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REGISTRATION_SUBMITTED',
      entityType: 'RegistrationApplication',
      entityId: record.applicationNo,
      summary: `Submitted ${record.type} application for ${record.unitName} (${record.applicationNo})`,
    });

    return persistedRecord;
  }

  async replyToQuery(
    auth: AuthenticatedContext,
    id: string,
    body: { replyNote: string; docFileName?: string },
  ) {
    const app = await this.persistence.findApplication(id);
    if (!app) throw new NotFoundException('Application not found');

    if (auth.effectiveRole === 'UNIT' && app.unitId !== auth.user.unitId) {
      throw new ForbiddenException('Not permitted for this unit');
    }
    if (auth.effectiveRole === 'ASSOCIATE' && !auth.authorisedUnitIds.includes(app.unitId)) {
      throw new ForbiddenException('Associate not authorised for this unit');
    }

    if (body.docFileName) {
      app.documents.push({
        docType: 'QUERY_CLARIFICATION',
        fileName: body.docFileName,
        fileSizeKb: 220,
        mimeType: 'application/pdf',
        uploadedAt: new Date().toISOString(),
      });
    }
    app.status = 'REPLIED';
    app.timeline.push({
      at: new Date().toISOString(),
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: 'REPLIED',
      note: body.replyNote,
    });
    const persistedApp = await this.persistence.saveApplication(app);

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REGISTRATION_QUERY_REPLIED',
      entityType: 'RegistrationApplication',
      entityId: app.applicationNo,
      summary: `Applicant replied to officer query on ${app.applicationNo}`,
    });

    return persistedApp;
  }

  async officerAction(
    auth: AuthenticatedContext,
    id: string,
    body: { action: 'RAISE_QUERY' | 'APPROVE' | 'REJECT'; note: string },
  ) {
    const app = await this.persistence.findApplication(id);
    if (!app) throw new NotFoundException('Application not found');

    if (body.action === 'RAISE_QUERY') {
      app.status = 'QUERY_RAISED';
    } else if (body.action === 'REJECT') {
      if (!body.note.trim()) throw new BadRequestException('Rejection reason is mandatory');
      app.status = 'REJECTED';
      app.approvedBy = auth.user.id;
    } else {
      app.status = 'APPROVED';
      app.approvedBy = auth.user.id;

      const unit = this.masterPersistence
        ? await this.masterPersistence.findUnit(app.unitId).catch((error: unknown) => {
            if (error instanceof NotFoundException) return undefined;
            throw error;
          })
        : this.storage.db.units.find((u) => u.id === app.unitId);
      if (app.type === 'PTRC' || app.type === 'PTEC') {
        const certNo = `${app.type}-GJ-${app.jurisdictionId.replace('JUR-', '')}-2026-${String(
          this.storage.db.certificates.length + 400,
        )}`;
        const qrToken = `QR-${certNo}`;
        app.certificateNo = certNo;
        app.qrCodeToken = qrToken;

        if (unit) {
          unit.status = 'ACTIVE';
          if (app.type === 'PTRC') unit.ptrcNumber = certNo;
          if (app.type === 'PTEC') unit.ptecNumber = certNo;
          if (this.masterPersistence) await this.masterPersistence.saveUnit(unit);
        }

        await this.persistence.saveCertificate({
          id: `CERT-${randomUUID()}`,
          certificateNo: certNo,
          type: app.type,
          unitId: app.unitId,
          unitName: app.unitName,
          applicationOrRefNo: app.applicationNo,
          issuedAt: new Date().toISOString(),
          validUntil: '2031-03-31',
          status: 'VALID',
          qrToken,
          payloadSummary: `${app.type} Certificate | ${app.unitName}`,
        });
      } else if (app.type === 'AMENDMENT' && unit) {
        unit.address = app.address;
        unit.registeredHeadcount = app.headcount;
        unit.authorisedSignatoryName = app.signatoryName;
        if (this.masterPersistence) await this.masterPersistence.saveUnit(unit);
      } else if (app.type === 'OWNERSHIP_CHANGE' && unit) {
        unit.constitution = app.constitution as typeof unit.constitution;
        unit.authorisedSignatoryName = app.signatoryName;
        if (this.masterPersistence) await this.masterPersistence.saveUnit(unit);
      } else if (app.type === 'SURRENDER' && unit) {
        unit.status = 'SURRENDERED';
        if (this.masterPersistence) await this.masterPersistence.saveUnit(unit);
        for (const c of await this.persistence.listCertificates([unit.id])) {
          if (c.unitId === unit.id && (c.type === 'PTRC' || c.type === 'PTEC')) {
            c.status = 'SURRENDERED';
            await this.persistence.saveCertificate(c);
          }
        }
      }
    }

    app.timeline.push({
      at: new Date().toISOString(),
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      action: body.action,
      note: body.note,
    });
    const persistedApp = await this.persistence.saveApplication(app);

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `REGISTRATION_${body.action}`,
      entityType: 'RegistrationApplication',
      entityId: app.applicationNo,
      summary: `${body.action} on ${app.applicationNo}: ${body.note}`,
      source: 'OFFICER_WORKBENCH',
    });

    return persistedApp;
  }
}
