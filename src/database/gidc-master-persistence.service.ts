import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { asc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type {
  EstateMaster,
  JurisdictionMaster,
  UnitMaster,
} from '../common/types.js';
import { decryptPan, encryptPan, fingerprintPan } from './pan-crypto.js';
import {
  gidcEstates,
  gidcJurisdictions,
  gidcUnitMasters,
  schema,
} from './schema.js';

@Injectable()
export class GidcMasterPersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  listEstates(): Promise<Array<typeof gidcEstates.$inferSelect>> {
    return this.database
      .select()
      .from(gidcEstates)
      .orderBy(asc(gidcEstates.nameEn));
  }

  async listEstateMasters(): Promise<EstateMaster[]> {
    const rows = await this.listEstates();
    return rows.map(({ id, code, nameEn, nameGu, region, jurisdictionId, district }) => ({
      id,
      code,
      nameEn,
      nameGu,
      region,
      jurisdictionId,
      district,
    }));
  }

  async findEstate(id: string): Promise<EstateMaster> {
    const [row] = await this.database
      .select()
      .from(gidcEstates)
      .where(eq(gidcEstates.id, id))
      .limit(1);
    if (!row) throw new NotFoundException(`Estate ${id} not found.`);
    return row;
  }

  async saveEstate(estate: EstateMaster): Promise<EstateMaster> {
    const [row] = await this.database
      .insert(gidcEstates)
      .values(estate)
      .onConflictDoUpdate({
        target: gidcEstates.id,
        set: {
          code: estate.code,
          nameEn: estate.nameEn,
          nameGu: estate.nameGu,
          region: estate.region,
          jurisdictionId: estate.jurisdictionId,
          district: estate.district,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  async listJurisdictions(): Promise<JurisdictionMaster[]> {
    const rows = await this.database
      .select()
      .from(gidcJurisdictions)
      .orderBy(asc(gidcJurisdictions.nameEn));
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      nameEn: row.nameEn,
      nameGu: row.nameGu,
      region: row.region,
      officerUserIds: row.officerUserIds as string[],
    }));
  }

  async findJurisdiction(id: string): Promise<JurisdictionMaster> {
    const [row] = await this.database
      .select()
      .from(gidcJurisdictions)
      .where(eq(gidcJurisdictions.id, id))
      .limit(1);
    if (!row) throw new NotFoundException(`Jurisdiction ${id} not found.`);
    return {
      ...row,
      officerUserIds: row.officerUserIds as string[],
    };
  }

  async saveJurisdiction(
    jurisdiction: JurisdictionMaster,
  ): Promise<JurisdictionMaster> {
    const [row] = await this.database
      .insert(gidcJurisdictions)
      .values(jurisdiction)
      .onConflictDoUpdate({
        target: gidcJurisdictions.id,
        set: {
          code: jurisdiction.code,
          nameEn: jurisdiction.nameEn,
          nameGu: jurisdiction.nameGu,
          region: jurisdiction.region,
          officerUserIds: jurisdiction.officerUserIds,
          updatedAt: new Date(),
        },
      })
      .returning();
    return {
      ...row,
      officerUserIds: row.officerUserIds as string[],
    };
  }

  async listUnits(): Promise<UnitMaster[]> {
    const rows = await this.database
      .select()
      .from(gidcUnitMasters)
      .orderBy(asc(gidcUnitMasters.name));
    return rows.map((row) => this.mapUnit(row));
  }

  async listActiveUnits(): Promise<UnitMaster[]> {
    const rows = await this.listUnits();
    return rows.filter((unit) => unit.status === 'ACTIVE');
  }

  async findUnit(id: string): Promise<UnitMaster> {
    const [row] = await this.database
      .select()
      .from(gidcUnitMasters)
      .where(eq(gidcUnitMasters.id, id))
      .limit(1);
    if (!row) throw new NotFoundException(`Unit ${id} not found.`);
    return this.mapUnit(row);
  }

  private mapUnit(
    row: typeof gidcUnitMasters.$inferSelect,
  ): UnitMaster {
    return {
      id: row.id,
      gidcUnitId: row.gidcUnitId,
      name: row.name,
      estateId: row.estateId,
      plotNo: row.plotNo,
      jurisdictionId: row.jurisdictionId,
      pan: decryptPan(row.panEncrypted),
      constitution: row.constitution as UnitMaster['constitution'],
      gstNumber: row.gstNumber ?? undefined,
      registrationDate: row.registrationDate ?? undefined,
      ptrcNumber: row.ptrcNumber ?? undefined,
      ptecNumber: row.ptecNumber ?? undefined,
      registeredHeadcount: row.registeredHeadcount,
      address: row.address,
      bankAccountMasked: row.bankAccountMasked,
      ifsc: row.ifsc,
      authorisedSignatoryName: row.authorisedSignatoryName,
      authorisedSignatoryMobile: row.authorisedSignatoryMobile,
      authorisedSignatoryEmail: row.authorisedSignatoryEmail,
      verifiedFirstLogin: row.verifiedFirstLogin,
      status: row.status as UnitMaster['status'],
      requireUnitAdminApproval: row.requireUnitAdminApproval,
      filingFrequency: (row.filingFrequency ?? 'MONTHLY') as UnitMaster['filingFrequency'],
    };
  }

  async saveUnit(unit: UnitMaster): Promise<UnitMaster> {
    const [row] = await this.database
      .insert(gidcUnitMasters)
      .values({
        ...unit,
        panEncrypted: encryptPan(unit.pan),
        panFingerprint: fingerprintPan(unit.pan),
        gstNumber: unit.gstNumber ?? null,
        registrationDate: unit.registrationDate ?? null,
        ptrcNumber: unit.ptrcNumber ?? null,
        ptecNumber: unit.ptecNumber ?? null,
        requireUnitAdminApproval: unit.requireUnitAdminApproval ?? false,
        filingFrequency: unit.filingFrequency ?? 'MONTHLY',
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: gidcUnitMasters.id,
        set: {
          gidcUnitId: unit.gidcUnitId,
          name: unit.name,
          estateId: unit.estateId,
          plotNo: unit.plotNo,
          jurisdictionId: unit.jurisdictionId,
          panEncrypted: encryptPan(unit.pan),
          panFingerprint: fingerprintPan(unit.pan),
          gstNumber: unit.gstNumber ?? null,
          registrationDate: unit.registrationDate ?? null,
          constitution: unit.constitution,
          ptrcNumber: unit.ptrcNumber ?? null,
          ptecNumber: unit.ptecNumber ?? null,
          registeredHeadcount: unit.registeredHeadcount,
          address: unit.address,
          bankAccountMasked: unit.bankAccountMasked,
          ifsc: unit.ifsc,
          authorisedSignatoryName: unit.authorisedSignatoryName,
          authorisedSignatoryMobile: unit.authorisedSignatoryMobile,
          authorisedSignatoryEmail: unit.authorisedSignatoryEmail,
          verifiedFirstLogin: unit.verifiedFirstLogin,
          status: unit.status,
          requireUnitAdminApproval: unit.requireUnitAdminApproval ?? false,
          filingFrequency: unit.filingFrequency ?? 'MONTHLY',
          updatedAt: new Date(),
        },
      })
      .returning();
    return this.mapUnit(row);
  }
}
