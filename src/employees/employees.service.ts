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
import { maskPan } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type { EmployeeMonthlyPay, EmployeeRecord } from '../common/types.js';
import { EngineService } from '../engine/engine.service.js';
import { EmployeePersistenceService } from './employee-persistence.service.js';
import { WorkflowPersistenceService } from '../database/workflow-persistence.service.js';
import { PtReturnRecord } from '../common/types.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';

@Injectable()
export class EmployeesService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly engine: EngineService,
    private readonly persistence: EmployeePersistenceService,
    @Optional() private readonly workflowPersistence?: WorkflowPersistenceService,
    @Optional() private readonly masterPersistence?: GidcMasterPersistenceService,
  ) {
    assertProductionDependencies('EmployeesService', {
      persistence,
      workflowPersistence,
      masterPersistence,
    });
  }

  private assertUnitScope(auth: AuthenticatedContext, unitId: string) {
    if (auth.effectiveRole === 'UNIT' && auth.user.unitId !== unitId) {
      throw new ForbiddenException('Access limited to own unit');
    }
    if (
      auth.effectiveRole === 'ASSOCIATE' &&
      !auth.authorisedUnitIds.includes(unitId)
    ) {
      throw new ForbiddenException('Associate not authorised for this unit');
    }
  }

  private assertPayHeads(payHeads: EmployeeRecord['payHeads']) {
    if (
      Object.values(payHeads).some(
        (amount) => !Number.isFinite(amount) || amount < 0,
      )
    ) {
      throw new BadRequestException(
        'Pay heads must be finite, non-negative amounts',
      );
    }
  }

  async listEmployees(auth: AuthenticatedContext, unitIdFilter?: string) {
    let allowedUnitIds: string[] | undefined;
    if (auth.effectiveRole === 'UNIT') {
      allowedUnitIds = auth.user.unitId ? [auth.user.unitId] : [];
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      allowedUnitIds = auth.authorisedUnitIds;
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      const units = this.masterPersistence
        ? await this.masterPersistence.listUnits()
        : this.storage.db.units;
      allowedUnitIds = units
        .filter((unit) => unit.jurisdictionId === auth.user.jurisdictionId)
        .map((unit) => unit.id);
    }

    if (unitIdFilter) {
      allowedUnitIds = allowedUnitIds
        ? allowedUnitIds.includes(unitIdFilter)
          ? [unitIdFilter]
          : []
        : [unitIdFilter];
    }

    const employees = await this.persistence.listEmployees(allowedUnitIds);
    return employees.map((employee) => ({
      ...employee,
      pan: maskPan(employee.pan, auth.effectiveRole),
    }));
  }

  async createEmployee(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      empCode: string;
      name: string;
      gender: EmployeeRecord['gender'];
      pan: string;
      joiningDate: string;
      leavingDate?: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory?: string;
      exemptionDocRef?: string;
    },
  ) {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    this.assertUnitScope(auth, unitId);

    const pan = body.pan.trim().toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new BadRequestException('Invalid PAN format');
    }
    if (!body.empCode.trim() || !body.name.trim()) {
      throw new BadRequestException('Employee code and name are required');
    }
    this.assertPayHeads(body.payHeads);

    const duplicate = await this.persistence.findActiveDuplicate(unitId, pan);
    if (duplicate) {
      throw new BadRequestException(
        `Duplicate PAN detected within unit (${duplicate.empCode} - ${duplicate.name})`,
      );
    }

    const employee: EmployeeRecord = {
      id: `EMP-${randomUUID()}`,
      unitId,
      empCode: body.empCode.trim(),
      name: body.name.trim(),
      gender: body.gender,
      pan,
      joiningDate: body.joiningDate,
      leavingDate: body.leavingDate || undefined,
      payHeads: body.payHeads,
      exemptionCategory: body.exemptionCategory ?? 'NONE',
      exemptionDocRef: body.exemptionDocRef,
      status: 'ACTIVE',
      history: [
        {
          at: new Date().toISOString(),
          by: auth.user.fullName,
          summary: 'Employee added to master',
        },
      ],
    };

    let saved: EmployeeRecord;
    try {
      saved = await this.persistence.saveEmployee(employee);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new BadRequestException(
          'Employee code or PAN is already registered for this unit',
        );
      }
      throw error;
    }
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_CREATED',
      entityType: 'EmployeeRecord',
      entityId: employee.id,
      summary: `Added employee ${employee.empCode} (${employee.name}) to unit ${unitId}`,
    });
    return {
      ...saved,
      pan: maskPan(saved.pan, auth.effectiveRole),
    };
  }

  async updateEmployee(
    auth: AuthenticatedContext,
    id: string,
    body: Partial<{
      name: string;
      gender: EmployeeRecord['gender'];
      leavingDate: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory: string;
      exemptionDocRef: string;
      status: 'ACTIVE' | 'INACTIVE';
    }>,
  ) {
    const employee = await this.persistence.findEmployee(id);
    if (!employee) throw new NotFoundException('Employee not found');
    this.assertUnitScope(auth, employee.unitId);

    if (body.name !== undefined) employee.name = body.name.trim();
    if (body.gender !== undefined) employee.gender = body.gender;
    if (body.leavingDate !== undefined) {
      employee.leavingDate = body.leavingDate || undefined;
    }
    if (body.payHeads !== undefined) employee.payHeads = body.payHeads;
    this.assertPayHeads(employee.payHeads);
    if (body.exemptionCategory !== undefined) {
      employee.exemptionCategory = body.exemptionCategory;
    }
    if (body.exemptionDocRef !== undefined) {
      employee.exemptionDocRef = body.exemptionDocRef;
    }
    if (body.status !== undefined) employee.status = body.status;
    employee.history.unshift({
      at: new Date().toISOString(),
      by: auth.user.fullName,
      summary: `Updated employee record (status: ${employee.status})`,
    });

    const saved = await this.persistence.saveEmployee(employee);
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_UPDATED',
      entityType: 'EmployeeRecord',
      entityId: employee.id,
      summary: `Updated employee ${employee.empCode} (${employee.name})`,
    });
    return {
      ...saved,
      pan: maskPan(saved.pan, auth.effectiveRole),
    };
  }

  async bulkUploadCsv(
    auth: AuthenticatedContext,
    unitId: string,
    csvText: string,
  ) {
    this.assertUnitScope(auth, unitId);
    const lines = csvText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) {
      throw new BadRequestException(
        'CSV must contain a header row and at least one data row',
      );
    }

    const errors: Array<{ row: number; empCode: string; error: string }> = [];
    let importedCount = 0;
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map((column) => column.trim());
      const [
        empCode,
        name,
        genderRaw,
        panRaw,
        joiningDate,
        basicStr,
        daStr,
        hraStr,
        bonusStr,
        otherStr,
        exemptionRaw,
      ] = cols;
      const rowNum = i + 1;
      if (!empCode || !name || !panRaw) {
        errors.push({
          row: rowNum,
          empCode: empCode || '-',
          error: 'Missing required empCode, name, or PAN',
        });
        continue;
      }

      const pan = panRaw.toUpperCase();
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
        errors.push({ row: rowNum, empCode, error: 'Invalid PAN format' });
        continue;
      }
      const gender = (genderRaw?.toUpperCase() ||
        'MALE') as EmployeeRecord['gender'];
      if (!['MALE', 'FEMALE', 'OTHER'].includes(gender)) {
        errors.push({
          row: rowNum,
          empCode,
          error: `Invalid gender (${genderRaw})`,
        });
        continue;
      }
      const payHeads = {
        basic: Number(basicStr ?? 0),
        da: Number(daStr ?? 0),
        hra: Number(hraStr ?? 0),
        bonus: Number(bonusStr ?? 0),
        otherAllowance: Number(otherStr ?? 0),
      };
      if (
        Object.values(payHeads).some(
          (amount) => !Number.isFinite(amount) || amount < 0,
        )
      ) {
        errors.push({
          row: rowNum,
          empCode,
          error: 'Negative or non-numeric pay head value',
        });
        continue;
      }

      const existing = await this.persistence.findByUnitPan(unitId, pan);
      if (
        !existing &&
        (await this.persistence.findActiveDuplicate(unitId, pan))
      ) {
        errors.push({
          row: rowNum,
          empCode,
          error: 'Duplicate active PAN in unit',
        });
        continue;
      }
      const employee: EmployeeRecord = existing
        ? {
            ...existing,
            empCode,
            name,
            gender,
            payHeads,
            exemptionCategory: exemptionRaw || existing.exemptionCategory,
            history: [
              {
                at: new Date().toISOString(),
                by: auth.user.fullName,
                summary: 'Updated via bulk CSV upload',
              },
              ...existing.history,
            ],
          }
        : {
            id: `EMP-${randomUUID()}`,
            unitId,
            empCode,
            name,
            gender,
            pan,
            joiningDate: joiningDate || '2026-04-01',
            payHeads,
            exemptionCategory: exemptionRaw || 'NONE',
            status: 'ACTIVE',
            history: [
              {
                at: new Date().toISOString(),
                by: auth.user.fullName,
                summary: 'Imported via bulk CSV upload',
              },
            ],
          };
      try {
        await this.persistence.saveEmployee(employee);
        importedCount += 1;
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error.code === '23505' || error.code === '23503')
        ) {
          errors.push({
            row: rowNum,
            empCode,
            error: 'Employee conflicts with an existing database record',
          });
          continue;
        }
        throw error;
      }
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_BULK_UPLOAD',
      entityType: 'EmployeeRecord',
      entityId: unitId,
      summary: `CSV upload for ${unitId}: ${importedCount} imported/updated, ${errors.length} row errors`,
    });
    const errorReportCsv =
      errors.length > 0
        ? [
            'Row,EmpCode,Error',
            ...errors.map(
              (error) => `${error.row},${error.empCode},"${error.error}"`,
            ),
          ].join('\n')
        : '';
    return {
      totalRows: lines.length - 1,
      importedCount,
      errorCount: errors.length,
      errors,
      errorReportCsv,
    };
  }

  async upsertMonthlyPay(
    auth: AuthenticatedContext,
    body: {
      unitId: string;
      period: string;
      employeeId: string;
      lopDays: number;
      arrears: number;
      exemptionCode?: string;
      exemptionDocRef?: string;
    },
  ): Promise<EmployeeMonthlyPay> {
    this.assertUnitScope(auth, body.unitId);
    const returns = this.workflowPersistence
      ? await this.workflowPersistence.list<PtReturnRecord>('PT_RETURN')
      : this.storage.db.returns;
    const lockedReturn = returns.find(
      (record) =>
        record.unitId === body.unitId &&
        record.period === body.period &&
        record.periodLocked,
    );
    if (lockedReturn) {
      throw new BadRequestException(
        `Period ${body.period} is locked after filing (${lockedReturn.acknowledgementNo}). Submit a Revised Return for changes.`,
      );
    }

    const employee = await this.persistence.findEmployee(body.employeeId);
    if (!employee || employee.unitId !== body.unitId) {
      throw new NotFoundException('Employee not found in unit');
    }
    const rule = await this.engine.selectRuleVersion(body.period);
    const totalDays = this.engine.getDaysInMonth(body.period);
    const calc = this.engine.calculateEmployee(
      {
        employeeId: employee.id,
        empCode: employee.empCode,
        name: employee.name,
        gender: employee.gender,
        payHeads: employee.payHeads,
        arrears: body.arrears,
        lopDays: body.lopDays,
        totalDaysInMonth: totalDays,
        joiningDate: employee.joiningDate,
        leavingDate: employee.leavingDate,
        exemptionCode: body.exemptionCode ?? employee.exemptionCategory,
        exemptionDocRef: body.exemptionDocRef ?? employee.exemptionDocRef,
      },
      body.period,
      rule,
    );
    return this.persistence.upsertMonthlyPay({
      id: `MP-${randomUUID()}`,
      unitId: body.unitId,
      period: body.period,
      employeeId: body.employeeId,
      grossPay: calc.grossMonthlyPay,
      ptLiablePay: calc.ptLiablePay,
      arrears: body.arrears,
      lopDays: body.lopDays,
      totalDaysInMonth: totalDays,
      exemptionCode: body.exemptionCode ?? employee.exemptionCategory,
      exemptionDocRef: body.exemptionDocRef ?? employee.exemptionDocRef,
      computedPt: calc.computedPt,
      ruleVersionUsed: rule.id,
      calculationTrace: calc.trace,
    });
  }

  async listMonthlyPays(
    auth: AuthenticatedContext,
    unitId: string,
    period: string,
  ) {
    this.assertUnitScope(auth, unitId);
    return this.persistence.getMonthlyPays(unitId, period);
  }
}
