import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type {
  CertificateRecord,
  RegistrationApplication,
} from '../common/types.js';
import {
  certificates,
  registrationApplications,
  schema,
} from '../database/schema.js';
import {
  decryptPan,
  decryptPrivateValue,
  encryptPan,
  encryptPrivateValue,
  fingerprintPan,
} from '../database/pan-crypto.js';

@Injectable()
export class RegistrationPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  private mapApplication(
    row: typeof registrationApplications.$inferSelect,
  ): RegistrationApplication {
    return {
      id: row.id,
      applicationNo: row.applicationNo,
      type: row.type as RegistrationApplication['type'],
      unitId: row.unitId,
      unitName: row.unitName,
      applicantName: row.applicantName,
      pan: decryptPan(row.panEncrypted),
      constitution: row.constitution,
      estateId: row.estateId,
      jurisdictionId: row.jurisdictionId,
      address: row.address,
      headcount: row.headcount,
      bankAccount: decryptPrivateValue(row.bankAccountEncrypted),
      ifsc: row.ifsc,
      signatoryName: row.signatoryName,
      documents:
        row.documents as RegistrationApplication['documents'],
      status: row.status as RegistrationApplication['status'],
      slaDeadline: row.slaDeadline.toISOString(),
      assignedOfficerId: row.assignedOfficerId ?? undefined,
      preparedBy: row.preparedBy,
      approvedBy: row.approvedBy ?? undefined,
      certificateNo: row.certificateNo ?? undefined,
      qrCodeToken: row.qrCodeToken ?? undefined,
      timeline: row.timeline as RegistrationApplication['timeline'],
      createdAt: row.createdAt.toISOString(),
    };
  }

  async listApplications(unitIds?: string[]): Promise<RegistrationApplication[]> {
    if (unitIds && unitIds.length === 0) return [];
    const rows = await this.database
      .select()
      .from(registrationApplications)
      .where(unitIds ? inArray(registrationApplications.unitId, unitIds) : undefined)
      .orderBy(desc(registrationApplications.createdAt));
    return rows.map((row) => this.mapApplication(row));
  }

  async findApplication(id: string): Promise<RegistrationApplication | undefined> {
    const [row] = await this.database
      .select()
      .from(registrationApplications)
      .where(eq(registrationApplications.id, id))
      .limit(1);
    return row ? this.mapApplication(row) : undefined;
  }

  async findApplicationByNo(applicationNo: string): Promise<RegistrationApplication | undefined> {
    const [row] = await this.database
      .select()
      .from(registrationApplications)
      .where(sql`lower(${registrationApplications.applicationNo}) = ${applicationNo.toLowerCase()}`)
      .limit(1);
    return row ? this.mapApplication(row) : undefined;
  }

  async findActiveDuplicatePan(
    pan: string,
    type: RegistrationApplication['type'],
    excludeUnitId: string,
  ): Promise<RegistrationApplication | undefined> {
    const [row] = await this.database
      .select()
      .from(registrationApplications)
      .where(
        sql`${registrationApplications.panFingerprint} = ${fingerprintPan(pan)}
          AND ${registrationApplications.type} = ${type}
          AND ${registrationApplications.status} <> 'REJECTED'
          AND ${registrationApplications.unitId} <> ${excludeUnitId}`,
      )
      .limit(1);
    return row ? this.mapApplication(row) : undefined;
  }

  async saveApplication(
    app: RegistrationApplication,
  ): Promise<RegistrationApplication> {
    const encryptedPan = encryptPan(app.pan);
    const panFingerprint = fingerprintPan(app.pan);
    const bankAccountEncrypted = encryptPrivateValue(app.bankAccount);
    const [saved] = await this.database
      .insert(registrationApplications)
      .values({
        id: app.id,
        applicationNo: app.applicationNo,
        type: app.type,
        unitId: app.unitId,
        unitName: app.unitName,
        applicantName: app.applicantName,
        panEncrypted: encryptedPan,
        panFingerprint,
        constitution: app.constitution,
        estateId: app.estateId,
        jurisdictionId: app.jurisdictionId,
        address: app.address,
        headcount: app.headcount,
        bankAccountEncrypted,
        ifsc: app.ifsc,
        signatoryName: app.signatoryName,
        documents: app.documents,
        status: app.status,
        slaDeadline: new Date(app.slaDeadline),
        assignedOfficerId: app.assignedOfficerId ?? null,
        preparedBy: app.preparedBy,
        approvedBy: app.approvedBy ?? null,
        certificateNo: app.certificateNo ?? null,
        qrCodeToken: app.qrCodeToken ?? null,
        timeline: app.timeline,
        createdAt: new Date(app.createdAt),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: registrationApplications.id,
        set: {
          applicationNo: app.applicationNo,
          type: app.type,
          unitId: app.unitId,
          unitName: app.unitName,
          applicantName: app.applicantName,
          panEncrypted: encryptedPan,
          panFingerprint,
          constitution: app.constitution,
          estateId: app.estateId,
          jurisdictionId: app.jurisdictionId,
          address: app.address,
          headcount: app.headcount,
          bankAccountEncrypted,
          ifsc: app.ifsc,
          signatoryName: app.signatoryName,
          documents: app.documents,
          status: app.status,
          slaDeadline: new Date(app.slaDeadline),
          assignedOfficerId: app.assignedOfficerId ?? null,
          preparedBy: app.preparedBy,
          approvedBy: app.approvedBy ?? null,
          certificateNo: app.certificateNo ?? null,
          qrCodeToken: app.qrCodeToken ?? null,
          timeline: app.timeline,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (!saved) throw new Error(`Registration application ${app.id} was not persisted.`);
    return this.mapApplication(saved);
  }

  private mapCertificate(
    row: typeof certificates.$inferSelect,
  ): CertificateRecord {
    return {
      id: row.id,
      certificateNo: row.certificateNo,
      type: row.type as CertificateRecord['type'],
      unitId: row.unitId,
      unitName: row.unitName,
      applicationOrRefNo: row.applicationOrRefNo,
      issuedAt: row.issuedAt.toISOString(),
      validUntil: row.validUntil?.toISOString(),
      status: row.status as CertificateRecord['status'],
      simulationStatus:
        row.simulationStatus === 'SIMULATED' ? 'SIMULATED' : undefined,
      qrToken: row.qrToken,
      payloadSummary: row.payloadSummary,
    };
  }

  async listCertificates(unitIds?: string[]): Promise<CertificateRecord[]> {
    if (unitIds && unitIds.length === 0) return [];
    const rows = await this.database
      .select()
      .from(certificates)
      .where(unitIds ? inArray(certificates.unitId, unitIds) : undefined)
      .orderBy(desc(certificates.issuedAt));
    return rows.map((row) => this.mapCertificate(row));
  }

  async findPublicCertificate(code: string): Promise<CertificateRecord | undefined> {
    const normalized = code.trim().toLowerCase();
    const [row] = await this.database
      .select()
      .from(certificates)
      .where(
        or(
          sql`lower(${certificates.qrToken}) = ${normalized}`,
          sql`lower(${certificates.certificateNo}) = ${normalized}`,
          sql`lower(${certificates.applicationOrRefNo}) = ${normalized}`,
        ),
      )
      .limit(1);
    return row ? this.mapCertificate(row) : undefined;
  }

  async saveCertificate(certificate: CertificateRecord): Promise<void> {
    await this.database
      .insert(certificates)
      .values({
        id: certificate.id,
        certificateNo: certificate.certificateNo,
        type: certificate.type,
        unitId: certificate.unitId,
        unitName: certificate.unitName,
        applicationOrRefNo: certificate.applicationOrRefNo,
        issuedAt: new Date(certificate.issuedAt),
        validUntil: certificate.validUntil ? new Date(certificate.validUntil) : null,
        status: certificate.status,
        simulationStatus: certificate.simulationStatus ?? null,
        qrToken: certificate.qrToken,
        payloadSummary: certificate.payloadSummary,
      })
      .onConflictDoUpdate({
        target: certificates.id,
        set: {
          status: certificate.status,
          simulationStatus: certificate.simulationStatus ?? null,
          validUntil: certificate.validUntil ? new Date(certificate.validUntil) : null,
        },
      });
  }
}
