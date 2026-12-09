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
import type { EmployeeMonthlyPay, EmployeeRecord } from '../common/types.js';
import { EngineService } from '../engine/engine.service.js';

@Injectable()
export class EmployeesService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly engine: EngineService,
  ) {}

  private assertUnitScope(auth: AuthenticatedContext, unitId: string) {
    if (auth.effectiveRole === 'UNIT' && auth.user.unitId !== unitId) {
      throw new ForbiddenException('Access limited to own unit');
    }
    if (auth.effectiveRole === 'ASSOCIATE' && !auth.authorisedUnitIds.includes(unitId)) {
      throw new ForbiddenException('Associate not authorised for this unit');
    }
  }

  private recomputeDuplicatePanFlags() {
    const panMap = new Map<string, Set<string>>();
    for (const emp of this.storage.db.employees) {
      if (emp.status !== 'ACTIVE') continue;
      const pan = emp.pan.toUpperCase();
      if (!panMap.has(pan)) panMap.set(pan, new Set());
      panMap.get(pan)!.add(emp.unitId);
    }

    for (const emp of this.storage.db.employees) {
      const pan = emp.pan.toUpperCase();
      const sameUnitCount = this.storage.db.employees.filter(
        (e) => e.status === 'ACTIVE' && e.unitId === emp.unitId && e.pan.toUpperCase() === pan,
      ).length;
      const units = Array.from(panMap.get(pan) ?? []);
      const otherUnits = units.filter((u) => u !== emp.unitId);
      if (otherUnits.length > 0 || sameUnitCount > 1) {
        emp.duplicatePanFlag = {
          flagged: true,
          otherUnitIds: otherUnits,
        };
      } else {
        emp.duplicatePanFlag = undefined;
      }
    }
  }

  listEmployees(auth: AuthenticatedContext, unitIdFilter?: string) {
    let list = this.storage.db.employees;
    if (auth.effectiveRole === 'UNIT') {
      list = list.filter((e) => e.unitId === auth.user.unitId);
    } else if (auth.effectiveRole === 'ASSOCIATE') {
      list = list.filter((e) => auth.authorisedUnitIds.includes(e.unitId));
    } else if (auth.effectiveRole === 'PT_OFFICER') {
      const jurUnits = this.storage.db.units
        .filter((u) => u.jurisdictionId === auth.user.jurisdictionId)
        .map((u) => u.id);
      list = list.filter((e) => jurUnits.includes(e.unitId));
    }

    if (unitIdFilter) {
      list = list.filter((e) => e.unitId === unitIdFilter);
    }

    return list.map((e) => ({
      ...e,
      pan: maskPan(e.pan, auth.effectiveRole),
    }));
  }

  createEmployee(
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
      throw new BadRequestException(`Invalid PAN format: ${pan}`);
    }

    const sameUnitDup = this.storage.db.employees.find(
      (e) => e.unitId === unitId && e.pan.toUpperCase() === pan && e.status === 'ACTIVE',
    );
    if (sameUnitDup) {
      throw new BadRequestException(
        `Duplicate PAN ${pan} detected within unit (${sameUnitDup.empCode} - ${sameUnitDup.name})`,
      );
    }

    const emp: EmployeeRecord = {
      id: `EMP-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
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

    this.storage.db.employees.push(emp);
    this.recomputeDuplicatePanFlags();
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_CREATED',
      entityType: 'EmployeeRecord',
      entityId: emp.id,
      summary: `Added employee ${emp.empCode} (${emp.name}) to unit ${unitId}`,
    });

    return emp;
  }

  updateEmployee(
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
    const emp = this.storage.db.employees.find((e) => e.id === id);
    if (!emp) throw new NotFoundException('Employee not found');
    this.assertUnitScope(auth, emp.unitId);

    if (body.name !== undefined) emp.name = body.name.trim();
    if (body.gender !== undefined) emp.gender = body.gender;
    if (body.leavingDate !== undefined) emp.leavingDate = body.leavingDate || undefined;
    if (body.payHeads !== undefined) emp.payHeads = body.payHeads;
    if (body.exemptionCategory !== undefined) emp.exemptionCategory = body.exemptionCategory;
    if (body.exemptionDocRef !== undefined) emp.exemptionDocRef = body.exemptionDocRef;
    if (body.status !== undefined) emp.status = body.status;

    emp.history.unshift({
      at: new Date().toISOString(),
      by: auth.user.fullName,
      summary: `Updated employee record (status: ${emp.status})`,
    });

    this.recomputeDuplicatePanFlags();
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_UPDATED',
      entityType: 'EmployeeRecord',
      entityId: emp.id,
      summary: `Updated employee ${emp.empCode} (${emp.name})`,
    });

    return emp;
  }

  /**
   * EM-02: Upload employee & monthly pay data from CSV with row-level validation & error report
   */
  bulkUploadCsv(auth: AuthenticatedContext, unitId: string, csvText: string) {
    this.assertUnitScope(auth, unitId);

    const lines = csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length < 2) {
      throw new BadRequestException('CSV must contain a header row and at least one data row');
    }

    const errors: Array<{ row: number; empCode: string; error: string }> = [];
    let importedCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map((c) => c.trim());
      const [empCode, name, genderRaw, panRaw, joiningDate, basicStr, daStr, hraStr, bonusStr, otherStr, exemptionRaw] = cols;
      const rowNum = i + 1;

      if (!empCode || !name || !panRaw) {
        errors.push({ row: rowNum, empCode: empCode || '-', error: 'Missing required empCode, name, or PAN' });
        continue;
      }

      const pan = panRaw.toUpperCase();
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
        errors.push({ row: rowNum, empCode, error: `Invalid PAN format (${pan})` });
        continue;
      }

      const gender = (genderRaw?.toUpperCase() || 'MALE') as EmployeeRecord['gender'];
      if (!['MALE', 'FEMALE', 'OTHER'].includes(gender)) {
        errors.push({ row: rowNum, empCode, error: `Invalid gender (${genderRaw})` });
        continue;
      }

      const basic = Number(basicStr ?? 0);
      const da = Number(daStr ?? 0);
      const hra = Number(hraStr ?? 0);
      const bonus = Number(bonusStr ?? 0);
      const otherAllowance = Number(otherStr ?? 0);

      if ([basic, da, hra, bonus, otherAllowance].some((n) => Number.isNaN(n) || n < 0)) {
        errors.push({ row: rowNum, empCode, error: 'Negative or non-numeric pay head value' });
        continue;
      }

      const existing = this.storage.db.employees.find(
        (e) => e.unitId === unitId && e.pan.toUpperCase() === pan,
      );
      if (existing) {
        existing.payHeads = { basic, da, hra, bonus, otherAllowance };
        existing.exemptionCategory = exemptionRaw || existing.exemptionCategory;
        existing.history.unshift({
          at: new Date().toISOString(),
          by: auth.user.fullName,
          summary: 'Updated via bulk CSV upload',
        });
      } else {
        this.storage.db.employees.push({
          id: `EMP-${Date.now()}-${i}`,
          unitId,
          empCode,
          name,
          gender,
          pan,
          joiningDate: joiningDate || '2026-04-01',
          payHeads: { basic, da, hra, bonus, otherAllowance },
          exemptionCategory: exemptionRaw || 'NONE',
          status: 'ACTIVE',
          history: [
            {
              at: new Date().toISOString(),
              by: auth.user.fullName,
              summary: 'Imported via bulk CSV upload',
            },
          ],
        });
      }
      importedCount += 1;
    }

    this.recomputeDuplicatePanFlags();
    this.storage.save();

    const errorReportCsv =
      errors.length > 0
        ? ['Row,EmpCode,Error', ...errors.map((e) => `${e.row},${e.empCode},"${e.error}"`)].join('\n')
        : '';

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_BULK_UPLOAD',
      entityType: 'EmployeeRecord',
      entityId: unitId,
      summary: `CSV upload for ${unitId}: ${importedCount} imported/updated, ${errors.length} row errors`,
    });

    return {
      totalRows: lines.length - 1,
      importedCount,
      errorCount: errors.length,
      errors,
      errorReportCsv,
    };
  }

  /**
   * EM-06 & EM-07: Monthly pay capture with LOP days, arrears & period lock enforcement
   */
  upsertMonthlyPay(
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
  ): EmployeeMonthlyPay {
    this.assertUnitScope(auth, body.unitId);

    // EM-07: Period locks on filing; later changes must go through a revised return
    const lockedReturn = this.storage.db.returns.find(
      (r) => r.unitId === body.unitId && r.period === body.period && r.periodLocked,
    );
    if (lockedReturn) {
      throw new BadRequestException(
        `Period ${body.period} is locked after filing (${lockedReturn.acknowledgementNo}). Submit a Revised Return for changes.`,
      );
    }

    const emp = this.storage.db.employees.find(
      (e) => e.id === body.employeeId && e.unitId === body.unitId,
    );
    if (!emp) throw new NotFoundException('Employee not found in unit');

    const rule = this.engine.selectRuleVersion(body.period);
    const totalDays = this.engine.getDaysInMonth(body.period);
    const calc = this.engine.calculateEmployee(
      {
        employeeId: emp.id,
        empCode: emp.empCode,
        name: emp.name,
        gender: emp.gender,
        payHeads: emp.payHeads,
        arrears: body.arrears,
        lopDays: body.lopDays,
        totalDaysInMonth: totalDays,
        joiningDate: emp.joiningDate,
        leavingDate: emp.leavingDate,
        exemptionCode: body.exemptionCode ?? emp.exemptionCategory,
        exemptionDocRef: body.exemptionDocRef ?? emp.exemptionDocRef,
      },
      body.period,
      rule,
    );

    const existingIdx = this.storage.db.monthlyPays.findIndex(
      (m) => m.unitId === body.unitId && m.period === body.period && m.employeeId === body.employeeId,
    );

    const entry: EmployeeMonthlyPay = {
      id: existingIdx >= 0 ? this.storage.db.monthlyPays[existingIdx].id : `MP-${Date.now()}`,
      unitId: body.unitId,
      period: body.period,
      employeeId: body.employeeId,
      grossPay: calc.grossMonthlyPay,
      ptLiablePay: calc.ptLiablePay,
      arrears: body.arrears,
      lopDays: body.lopDays,
      totalDaysInMonth: totalDays,
      exemptionCode: body.exemptionCode ?? emp.exemptionCategory,
      exemptionDocRef: body.exemptionDocRef ?? emp.exemptionDocRef,
      computedPt: calc.computedPt,
      ruleVersionUsed: rule.id,
      calculationTrace: calc.trace,
    };

    if (existingIdx >= 0) {
      this.storage.db.monthlyPays[existingIdx] = entry;
    } else {
      this.storage.db.monthlyPays.push(entry);
    }
    this.storage.save();
    return entry;
  }

  listMonthlyPays(auth: AuthenticatedContext, unitId: string, period: string) {
    this.assertUnitScope(auth, unitId);
    return this.storage.db.monthlyPays.filter((m) => m.unitId === unitId && m.period === period);
  }
}
