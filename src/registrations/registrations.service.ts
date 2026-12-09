import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { StorageService } from '../common/storage.service.js';
import type { CertificateRecord, RegistrationApplication } from '../common/types.js';

@Injectable()
export class RegistrationsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  listApplications(auth: AuthenticatedContext): RegistrationApplication[] {
    const apps = this.storage.db.registrations;
    if (auth.effectiveRole === 'UNIT') {
      return apps.filter((a) => a.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return apps.filter((a) => auth.authorisedUnitIds.includes(a.unitId));
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      const delegatedJurisdictions = this.storage.db.officerDelegations
        .filter((d) => auth.delegatedFromUserIds.includes(d.fromUserId))
        .map((d) => d.jurisdictionId);
      return apps.filter(
        (a) =>
          a.jurisdictionId === auth.user.jurisdictionId ||
          delegatedJurisdictions.includes(a.jurisdictionId),
      );
    }
    return apps;
  }

  trackPublicByApplicationNo(applicationNo: string) {
    const app = this.storage.db.registrations.find(
      (a) => a.applicationNo.toUpperCase() === applicationNo.trim().toUpperCase(),
    );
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

  verifyPublicCertificate(code: string) {
    const norm = code.trim().toUpperCase();
    const cert = this.storage.db.certificates.find(
      (c) =>
        c.qrToken.toUpperCase() === norm ||
        c.certificateNo.toUpperCase() === norm ||
        c.applicationOrRefNo.toUpperCase() === norm,
    );
    if (!cert) {
      throw new NotFoundException(`No valid certificate, acknowledgement, or receipt found for ${code}`);
    }
    return {
      verified: cert.status === 'VALID',
      certificate: cert,
      verifiedAt: new Date().toISOString(),
    };
  }

  listCertificates(auth: AuthenticatedContext): CertificateRecord[] {
    const certs = this.storage.db.certificates;
    if (auth.effectiveRole === 'UNIT') {
      return certs.filter((c) => c.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return certs.filter((c) => auth.authorisedUnitIds.includes(c.unitId));
    }
    return certs;
  }

  submitApplication(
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
  ): RegistrationApplication {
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

    const estate = this.storage.db.estates.find((e) => e.id === body.estateId) ?? this.storage.db.estates[0];
    const normPan = body.pan.trim().toUpperCase();

    // RG-04: Block duplicate active PTRC/PTEC applications with same PAN
    if (body.type === 'PTRC' || body.type === 'PTEC') {
      const existingActive = this.storage.db.registrations.find(
        (r) =>
          r.pan.toUpperCase() === normPan &&
          r.type === body.type &&
          r.status !== 'REJECTED' &&
          r.unitId !== targetUnitId,
      );
      if (existingActive) {
        throw new BadRequestException(
          `Duplicate ${body.type} registration blocked for PAN ${normPan} (existing application ${existingActive.applicationNo})`,
        );
      }
    }

    // RG-08: Surrender/cancellation checks pending returns and open dues
    if (body.type === 'SURRENDER') {
      const pendingReturns = this.storage.db.returns.filter(
        (r) => r.unitId === targetUnitId && !['CLOSED', 'FILED_PAID'].includes(r.status),
      );
      const openDemands = this.storage.db.demands.filter(
        (d) => d.unitId === targetUnitId && d.balanceAmount > 0 && d.status !== 'CANCELLED',
      );
      if (pendingReturns.length > 0 || openDemands.length > 0) {
        throw new BadRequestException(
          `Cannot apply for surrender: ${pendingReturns.length} pending return(s) and ${openDemands.length} open demand(s) must be cleared first.`,
        );
      }
    }

    const jurisdiction =
      this.storage.db.jurisdictions.find((j) => j.id === estate.jurisdictionId) ??
      this.storage.db.jurisdictions[0];

    const appNo = `APP-${body.type}-2026-${String(this.storage.db.registrations.length + 101).padStart(4, '0')}`;
    const slaDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const record: RegistrationApplication = {
      id: `REG-${Date.now()}`,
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

    this.storage.db.registrations.unshift(record);
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REGISTRATION_SUBMITTED',
      entityType: 'RegistrationApplication',
      entityId: record.applicationNo,
      summary: `Submitted ${record.type} application for ${record.unitName} (${record.applicationNo})`,
    });

    return record;
  }

  replyToQuery(
    auth: AuthenticatedContext,
    id: string,
    body: { replyNote: string; docFileName?: string },
  ) {
    const app = this.storage.db.registrations.find((a) => a.id === id);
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
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REGISTRATION_QUERY_REPLIED',
      entityType: 'RegistrationApplication',
      entityId: app.applicationNo,
      summary: `Applicant replied to officer query on ${app.applicationNo}`,
    });

    return app;
  }

  officerAction(
    auth: AuthenticatedContext,
    id: string,
    body: { action: 'RAISE_QUERY' | 'APPROVE' | 'REJECT'; note: string },
  ) {
    const app = this.storage.db.registrations.find((a) => a.id === id);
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

      const unit = this.storage.db.units.find((u) => u.id === app.unitId);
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
        }

        this.storage.db.certificates.unshift({
          id: `CERT-${Date.now()}`,
          certificateNo: certNo,
          type: app.type,
          unitId: app.unitId,
          unitName: app.unitName,
          applicationOrRefNo: app.applicationNo,
          issuedAt: new Date().toISOString(),
          validUntil: '2031-03-31',
          status: 'VALID',
          qrToken,
          payloadSummary: `${app.type} Certificate | ${app.unitName} | PAN: ${app.pan}`,
        });
      } else if (app.type === 'AMENDMENT' && unit) {
        unit.address = app.address;
        unit.registeredHeadcount = app.headcount;
        unit.authorisedSignatoryName = app.signatoryName;
      } else if (app.type === 'OWNERSHIP_CHANGE' && unit) {
        unit.constitution = app.constitution as typeof unit.constitution;
        unit.authorisedSignatoryName = app.signatoryName;
      } else if (app.type === 'SURRENDER' && unit) {
        unit.status = 'SURRENDERED';
        for (const c of this.storage.db.certificates) {
          if (c.unitId === unit.id && (c.type === 'PTRC' || c.type === 'PTEC')) {
            c.status = 'SURRENDERED';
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
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `REGISTRATION_${body.action}`,
      entityType: 'RegistrationApplication',
      entityId: app.applicationNo,
      summary: `${body.action} on ${app.applicationNo}: ${body.note}`,
      source: 'OFFICER_WORKBENCH',
    });

    return app;
  }
}
