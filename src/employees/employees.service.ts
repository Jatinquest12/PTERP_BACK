import { randomUUID } from 'node:crypto';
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
import { hasUnitPermission, maskPan } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  EmployeeBankProfile,
  EmployeeMonthlyPay,
  EmployeeRecord,
  HrPtSubmissionRecord,
  NotificationItem,
  PtReturnRecord,
  UnitPermission,
} from '../common/types.js';
import {
  buildMinimalXlsxBuffer,
  convertXlsxBufferToCsvText,
} from '../payments/xlsx-reader.js';
import {
  looksLikeHrPayrollPtSheet,
  parseHrPayrollPtSheet,
} from '../payments/pt-statement-import.js';
import { EngineService } from '../engine/engine.service.js';
import { EmployeePersistenceService } from './employee-persistence.service.js';
import { WorkflowPersistenceService } from '../database/workflow-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';

function parseEmployeeCsvLine(line: string): string[] {
  const cols: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      quoted = true;
    } else if (ch === ',') {
      cols.push(field.trim());
      field = '';
    } else {
      field += ch;
    }
  }
  cols.push(field.trim());
  return cols;
}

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

  private assertUnitPermission(
    auth: AuthenticatedContext,
    permission: UnitPermission,
  ) {
    if (
      auth.effectiveRole === 'UNIT' &&
      !hasUnitPermission(auth.user, permission)
    ) {
      throw new ForbiddenException(
        `Missing required unit permission: ${permission}`,
      );
    }
  }

  private extractBulkCsvText(csvText?: string, fileBase64?: string): string {
    if (fileBase64) {
      const buf = Buffer.from(fileBase64, 'base64');
      if (buf.subarray(0, 2).toString('utf8') === 'PK') {
        return convertXlsxBufferToCsvText(buf);
      }
      return buf.toString('utf8');
    }
    const raw = csvText ?? '';
    if (raw.startsWith('PK\x03\x04') || raw.includes('xl/worksheets/')) {
      throw new BadRequestException(
        'Upload .xlsx as binary/base64 or save as .csv for Employee Master upload.',
      );
    }
    return raw;
  }

  getEmployeeTemplateCsv(): string {
    return [
      'empCode,name,email,mobile,gender,pan,address,designation,department,joiningDate,basic,da,hra,bonus,other,exemption',
      'EMP101,Ramesh Patel,ramesh@example.com,9876543210,MALE,ABCPR1234F,Ahmedabad,Technician,Production,2026-04-01,15000,2000,3000,0,0,NONE',
    ].join('\n');
  }

  getEmployeeTemplateXlsx(): Buffer {
    return buildMinimalXlsxBuffer(
      [
        'empCode',
        'name',
        'email',
        'mobile',
        'gender',
        'pan',
        'address',
        'designation',
        'department',
        'joiningDate',
        'basic',
        'da',
        'hra',
        'bonus',
        'other',
        'exemption',
      ],
      [
        [
          'EMP101',
          'Ramesh Patel',
          'ramesh@example.com',
          '9876543210',
          'MALE',
          'ABCPR1234F',
          'Ahmedabad',
          'Technician',
          'Production',
          '2026-04-01',
          15000,
          2000,
          3000,
          0,
          0,
          'NONE',
        ],
      ],
    );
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
      email?: string;
      mobile?: string;
      gender: EmployeeRecord['gender'];
      pan: string;
      address?: string;
      designation?: string;
      department?: string;
      joiningDate: string;
      leavingDate?: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory?: string;
      exemptionDocRef?: string;
    },
  ) {
    this.assertUnitPermission(auth, 'EMPLOYEES_CREATE');
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    this.assertUnitScope(auth, unitId);

    const email = body.email?.trim() || undefined;
    const mobile = body.mobile?.trim() || undefined;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException('Invalid employee email address');
    }
    if (mobile && !/^[0-9+\-\s]{8,15}$/.test(mobile)) {
      throw new BadRequestException('Invalid employee mobile number');
    }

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
      email,
      mobile,
      gender: body.gender,
      pan,
      address: body.address?.trim() || undefined,
      designation: body.designation?.trim() || undefined,
      department: body.department?.trim() || undefined,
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
      email: string;
      mobile: string;
      gender: EmployeeRecord['gender'];
      address: string;
      designation: string;
      department: string;
      joiningDate: string;
      leavingDate: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory: string;
      exemptionDocRef: string;
      status: 'ACTIVE' | 'INACTIVE';
      revisionNote: string;
    }>,
  ) {
    this.assertUnitPermission(auth, 'EMPLOYEES_EDIT');
    const employee = await this.persistence.findEmployee(id);
    if (!employee) throw new NotFoundException('Employee not found');
    this.assertUnitScope(auth, employee.unitId);

    const payHeadsChanged = body.payHeads !== undefined;
    if (payHeadsChanged) {
      this.assertUnitPermission(auth, 'SALARY_MANAGE');
    }
    if (body.name !== undefined) employee.name = body.name.trim();
    if (body.email !== undefined) {
      const email = body.email.trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new BadRequestException('Invalid employee email address');
      }
      employee.email = email || undefined;
    }
    if (body.mobile !== undefined) {
      const mobile = body.mobile.trim();
      if (mobile && !/^[0-9+\-\s]{8,15}$/.test(mobile)) {
        throw new BadRequestException('Invalid employee mobile number');
      }
      employee.mobile = mobile || undefined;
    }
    if (body.gender !== undefined) employee.gender = body.gender;
    if (body.address !== undefined) employee.address = body.address.trim() || undefined;
    if (body.designation !== undefined) {
      employee.designation = body.designation.trim() || undefined;
    }
    if (body.department !== undefined) {
      employee.department = body.department.trim() || undefined;
    }
    if (body.joiningDate !== undefined && body.joiningDate.trim()) {
      employee.joiningDate = body.joiningDate.trim();
    }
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
      summary:
        body.revisionNote?.trim() ||
        (payHeadsChanged
          ? `Salary/employee updated (status: ${employee.status})`
          : `Updated employee record (status: ${employee.status})`),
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

  private async parseBulkEmployees(
    unitId: string,
    rawInput: { csvText?: string; fileBase64?: string },
  ) {
    const csvText = this.extractBulkCsvText(
      rawInput.csvText,
      rawInput.fileBase64,
    );
    const lines = csvText
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) {
      throw new BadRequestException(
        'CSV/Excel file must contain a header row and at least one data row',
      );
    }

    if (looksLikeHrPayrollPtSheet(csvText)) {
      return this.buildPayrollSheetBulkParse(unitId, csvText);
    }

    const normalizedHeaders = parseEmployeeCsvLine(lines[0]).map((c) =>
      c.toLowerCase().replace(/[^a-z0-9]/g, ''),
    );
    const colIndex = (aliases: string[], fallback = -1) => {
      const found = normalizedHeaders.findIndex((h) => aliases.includes(h));
      return found >= 0 ? found : fallback;
    };
    const idx = {
      empCode: colIndex(['empcode', 'employeecode', 'code', 'employeeid'], 0),
      name: colIndex(['name', 'employeename'], 1),
      email: colIndex(['email', 'emailaddress'], -1),
      mobile: colIndex(['mobile', 'mobilenumber', 'phone'], -1),
      gender: colIndex(['gender', 'sex'], 2),
      pan: colIndex(['pan', 'panno', 'pannumber'], 3),
      address: colIndex(['address'], -1),
      designation: colIndex(['designation', 'role'], -1),
      department: colIndex(['department', 'dept'], -1),
      joiningDate: colIndex(['joiningdate', 'doj', 'dateofjoining'], 4),
      basic: colIndex(['basic', 'basicpay', 'basicsalary'], 5),
      da: colIndex(['da', 'dapay'], 6),
      hra: colIndex(['hra', 'hrapay'], 7),
      bonus: colIndex(['bonus', 'bonuspay'], 8),
      other: colIndex(['other', 'otherallowance', 'otherallowancepay'], 9),
      exemption: colIndex(['exemption', 'exemptioncategory'], 10),
    };

    const existingUnitEmployees = await this.persistence.listEmployees([unitId]);
    const existingByPan = new Map(
      existingUnitEmployees.map((emp) => [emp.pan.toUpperCase(), emp]),
    );
    const existingByCode = new Map(
      existingUnitEmployees.map((emp) => [emp.empCode.toUpperCase(), emp]),
    );
    const seenPansInFile = new Set<string>();
    const seenCodesInFile = new Set<string>();

    const errors: Array<{ row: number; empCode: string; name?: string; error: string; kind: 'INVALID' | 'DUPLICATE' }> = [];
    const validRows: Array<{
      row: number;
      mode: 'CREATE' | 'UPDATE';
      existingId?: string;
      empCode: string;
      name: string;
      email?: string;
      mobile?: string;
      gender: EmployeeRecord['gender'];
      pan: string;
      address?: string;
      designation?: string;
      department?: string;
      joiningDate: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory: string;
    }> = [];

    for (let i = 1; i < lines.length; i += 1) {
      const cols = parseEmployeeCsvLine(lines[i]);
      const empCode = cols[idx.empCode] ?? '';
      const name = cols[idx.name] ?? '';
      const emailRaw = idx.email >= 0 ? (cols[idx.email] ?? '') : '';
      const mobileRaw = idx.mobile >= 0 ? (cols[idx.mobile] ?? '') : '';
      const genderRaw = cols[idx.gender] ?? '';
      const panRaw = cols[idx.pan] ?? '';
      const addressRaw = idx.address >= 0 ? (cols[idx.address] ?? '') : '';
      const designationRaw =
        idx.designation >= 0 ? (cols[idx.designation] ?? '') : '';
      const departmentRaw =
        idx.department >= 0 ? (cols[idx.department] ?? '') : '';
      const joiningDate = cols[idx.joiningDate] ?? '';
      const basicStr = cols[idx.basic];
      const daStr = cols[idx.da];
      const hraStr = cols[idx.hra];
      const bonusStr = cols[idx.bonus];
      const otherStr = cols[idx.other];
      const exemptionRaw = cols[idx.exemption] ?? '';
      const rowNum = i + 1;

      if (!empCode || !name || !panRaw) {
        errors.push({
          row: rowNum,
          empCode: empCode || '-',
          name: name || '-',
          error: 'Missing required empCode, name, or PAN',
          kind: 'INVALID',
        });
        continue;
      }
      const pan = panRaw.toUpperCase();
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
        errors.push({
          row: rowNum,
          empCode,
          name,
          error: 'Invalid PAN format',
          kind: 'INVALID',
        });
        continue;
      }
      if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
        errors.push({
          row: rowNum,
          empCode,
          name,
          error: 'Invalid email address',
          kind: 'INVALID',
        });
        continue;
      }
      if (mobileRaw && !/^[0-9+\-\s]{8,15}$/.test(mobileRaw)) {
        errors.push({
          row: rowNum,
          empCode,
          name,
          error: 'Invalid mobile number',
          kind: 'INVALID',
        });
        continue;
      }
      const gender = (genderRaw?.toUpperCase() ||
        'MALE') as EmployeeRecord['gender'];
      if (!['MALE', 'FEMALE', 'OTHER'].includes(gender)) {
        errors.push({
          row: rowNum,
          empCode,
          name,
          error: `Invalid gender (${genderRaw})`,
          kind: 'INVALID',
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
          name,
          error: 'Negative or non-numeric pay head value',
          kind: 'INVALID',
        });
        continue;
      }

      if (seenPansInFile.has(pan) || seenCodesInFile.has(empCode.toUpperCase())) {
        errors.push({
          row: rowNum,
          empCode,
          name,
          error: 'Duplicate employee code or PAN within uploaded file',
          kind: 'DUPLICATE',
        });
        continue;
      }
      seenPansInFile.add(pan);
      seenCodesInFile.add(empCode.toUpperCase());

      const existing =
        existingByPan.get(pan) ?? existingByCode.get(empCode.toUpperCase());
      if (existing && existing.pan.toUpperCase() !== pan) {
        errors.push({
          row: rowNum,
          empCode,
          name,
          error: `Duplicate employee code (${empCode}) belongs to another PAN`,
          kind: 'DUPLICATE',
        });
        continue;
      }

      validRows.push({
        row: rowNum,
        mode: existing ? 'UPDATE' : 'CREATE',
        existingId: existing?.id,
        empCode,
        name,
        email: emailRaw || undefined,
        mobile: mobileRaw || undefined,
        gender,
        pan,
        address: addressRaw || undefined,
        designation: designationRaw || undefined,
        department: departmentRaw || undefined,
        joiningDate: joiningDate || existing?.joiningDate || '2026-04-01',
        payHeads,
        exemptionCategory: exemptionRaw || existing?.exemptionCategory || 'NONE',
      });
    }

    const duplicateCount = errors.filter((e) => e.kind === 'DUPLICATE').length;
    const invalidCount = errors.filter((e) => e.kind === 'INVALID').length;
    const errorReportCsv =
      errors.length > 0
        ? [
            'Row,EmpCode,Name,Type,Error',
            ...errors.map(
              (error) =>
                `${error.row},"${error.empCode}","${error.name ?? '-'}",${error.kind},"${error.error.replace(/"/g, '""')}"`,
            ),
          ].join('\n')
        : '';

    return {
      detectedFormat: 'EMPLOYEE_MASTER' as const,
      detectedPeriod: undefined as string | undefined,
      detectedUnitName: undefined as string | undefined,
      detectedProject: undefined as string | undefined,
      totalSalary: undefined as number | undefined,
      totalExtractedPt: undefined as number | undefined,
      totalRows: lines.length - 1,
      validRows,
      errors,
      duplicateCount,
      invalidCount,
      errorReportCsv,
    };
  }

  private async buildPayrollSheetBulkParse(unitId: string, csvText: string) {
    const parsed = parseHrPayrollPtSheet(csvText);
    const [existingUnitEmployees, existingMonthlyPays, allBanks] =
      await Promise.all([
        this.persistence.listEmployees([unitId]),
        parsed.metadata.period
          ? this.persistence.getMonthlyPays(unitId, parsed.metadata.period)
          : Promise.resolve([] as EmployeeMonthlyPay[]),
        this.workflowPersistence
          ? this.workflowPersistence.list<EmployeeBankProfile>('EMPLOYEE_BANK')
          : Promise.resolve(this.storage.db.employeeBanks ?? []),
      ]);
    const existingByName = new Map(
      existingUnitEmployees.map((emp) => [
        emp.name.trim().replace(/\s+/g, ' ').toLowerCase(),
        emp,
      ]),
    );
    const monthlyPayByEmpId = new Map(
      existingMonthlyPays.map((mp) => [mp.employeeId, mp]),
    );
    const bankByEmpId = new Map(
      allBanks
        .filter((b) => b.unitId === unitId)
        .map((b) => [b.employeeId, b]),
    );
    const usedCodes = new Set(
      existingUnitEmployees.map((emp) => emp.empCode.toUpperCase()),
    );
    const usedPans = new Set(
      existingUnitEmployees.map((emp) => emp.pan.toUpperCase()),
    );
    const seenNamesInFile = new Set<string>();

    const errors: Array<{
      row: number;
      empCode: string;
      name?: string;
      error: string;
      kind: 'INVALID' | 'DUPLICATE';
    }> = parsed.errors.map((err) => ({
      row: err.rowNumber,
      empCode: '-',
      name: err.name ?? '-',
      error: err.message,
      kind: 'INVALID' as const,
    }));

    const validRows: Array<{
      row: number;
      mode: 'CREATE' | 'UPDATE';
      existingId?: string;
      empCode: string;
      name: string;
      email?: string;
      mobile?: string;
      gender: EmployeeRecord['gender'];
      pan: string;
      address?: string;
      designation?: string;
      department?: string;
      joiningDate: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory: string;
      lopDays?: number;
      payableDays?: number;
      salaryTotal?: number;
      netPayableSalary?: number;
      pfDeduction?: number;
      esicDeduction?: number;
      bankAccountNo?: string;
      bankName?: string;
      ifscCode?: string;
      extractedPt?: number;
      changes?: string[];
    }> = [];

    let panSeq = 1;
    let codeSeq = 1;
    const nextUniqueCode = (serialNo: string) => {
      const numeric = /^\d+$/.test(serialNo) ? Number(serialNo) : codeSeq;
      let candidate = `EMP-${String(numeric).padStart(3, '0')}`;
      while (usedCodes.has(candidate)) {
        codeSeq += 1;
        candidate = `EMP-${String(codeSeq).padStart(3, '0')}`;
      }
      usedCodes.add(candidate);
      return candidate;
    };
    const nextUniquePan = () => {
      while (true) {
        const candidate = `DEMOP${String(panSeq).padStart(4, '0')}A`;
        panSeq += 1;
        if (!usedPans.has(candidate)) {
          usedPans.add(candidate);
          return candidate;
        }
      }
    };

    for (const row of parsed.rows) {
      const normalizedName = row.name.toLowerCase();
      if (seenNamesInFile.has(normalizedName)) {
        errors.push({
          row: row.rowNumber,
          empCode: '-',
          name: row.name,
          error: 'Duplicate employee name within uploaded sheet',
          kind: 'DUPLICATE',
        });
        continue;
      }
      seenNamesInFile.add(normalizedName);

      const existing = existingByName.get(normalizedName);
      const empCode = existing ? existing.empCode : nextUniqueCode(row.serialNo);
      const pan = existing ? existing.pan : nextUniquePan();
      const changes: string[] = [];
      if (existing) {
        const priorMp = monthlyPayByEmpId.get(existing.id);
        const priorBank = bankByEmpId.get(existing.id);
        const prevGross =
          priorMp?.grossPay ??
          existing.payHeads.basic +
            existing.payHeads.da +
            existing.payHeads.hra +
            existing.payHeads.bonus +
            existing.payHeads.otherAllowance;
        if (Math.round(prevGross) !== Math.round(row.salaryTotal)) {
          changes.push(
            `Gross: ₹${Math.round(prevGross).toLocaleString('en-IN')} -> ₹${Math.round(row.salaryTotal).toLocaleString('en-IN')}`,
          );
        }
        if (
          row.netPayableSalary !== undefined &&
          priorBank?.netPayableSalary !== undefined &&
          Math.round(priorBank.netPayableSalary) !== Math.round(row.netPayableSalary)
        ) {
          changes.push(
            `Net: ₹${Math.round(priorBank.netPayableSalary).toLocaleString('en-IN')} -> ₹${Math.round(row.netPayableSalary).toLocaleString('en-IN')}`,
          );
        }
        if (
          row.payableDays !== undefined &&
          priorBank?.payableDays !== undefined &&
          priorBank.payableDays !== row.payableDays
        ) {
          changes.push(`Days: ${priorBank.payableDays} -> ${row.payableDays}`);
        }
        if (
          priorBank?.extractedPt !== undefined &&
          Math.round(priorBank.extractedPt) !== Math.round(row.extractedPt)
        ) {
          changes.push(
            `PT: ₹${Math.round(priorBank.extractedPt)} -> ₹${Math.round(row.extractedPt)}`,
          );
        } else if (
          priorMp &&
          Math.round(priorMp.computedPt) !== Math.round(row.extractedPt)
        ) {
          changes.push(
            `PT: ₹${Math.round(priorMp.computedPt)} -> ₹${Math.round(row.extractedPt)}`,
          );
        }
      }

      validRows.push({
        row: row.rowNumber,
        mode: existing ? 'UPDATE' : 'CREATE',
        existingId: existing?.id,
        empCode,
        name: row.name,
        gender: existing?.gender ?? 'MALE',
        pan,
        designation: row.designation ?? existing?.designation,
        department: row.department ?? existing?.department,
        joiningDate: existing?.joiningDate ?? '2026-04-01',
        payHeads: {
          basic: row.basicPay,
          da: row.daPay,
          hra: row.hraPay,
          bonus: row.bonusPay,
          otherAllowance: row.otherAllowancePay,
        },
        exemptionCategory: existing?.exemptionCategory ?? 'NONE',
        lopDays: row.lopDays,
        payableDays: row.payableDays,
        salaryTotal: row.salaryTotal,
        netPayableSalary: row.netPayableSalary,
        pfDeduction: row.pfDeduction,
        esicDeduction: row.esicDeduction,
        bankAccountNo: row.bankAccountNo,
        bankName: row.bankName,
        ifscCode: row.ifscCode,
        extractedPt: row.extractedPt,
        ...(changes.length > 0 ? { changes } : {}),
      });
    }

    const duplicateCount = errors.filter((e) => e.kind === 'DUPLICATE').length;
    const invalidCount = errors.filter((e) => e.kind === 'INVALID').length;
    const errorReportCsv =
      errors.length > 0
        ? [
            'Row,EmpCode,Name,Type,Error',
            ...errors.map(
              (error) =>
                `${error.row},"${error.empCode}","${error.name ?? '-'}",${error.kind},"${error.error.replace(/"/g, '""')}"`,
            ),
          ].join('\n')
        : '';

    return {
      detectedFormat: 'PAYROLL_PT_SHEET' as const,
      detectedPeriod: parsed.metadata.period,
      detectedUnitName: parsed.metadata.unitName,
      detectedProject: parsed.metadata.projectName,
      totalSalary: parsed.totalSalary,
      totalNetPayableSalary: parsed.totalNetPayableSalary,
      totalExtractedPt: parsed.totalExtractedPt,
      totalRows: parsed.totalRows,
      validRows,
      errors,
      duplicateCount,
      invalidCount,
      errorReportCsv,
    };
  }

  async previewBulkUpload(
    auth: AuthenticatedContext,
    body: { unitId?: string; csvText?: string; fileBase64?: string },
  ) {
    this.assertUnitPermission(auth, 'EMPLOYEES_IMPORT');
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    this.assertUnitScope(auth, unitId);

    const parsed = await this.parseBulkEmployees(unitId, body);
    const newCount = parsed.validRows.filter((r) => r.mode === 'CREATE').length;
    const updateCount = parsed.validRows.filter((r) => r.mode === 'UPDATE').length;
    return {
      detectedFormat: parsed.detectedFormat,
      detectedPeriod: parsed.detectedPeriod,
      detectedUnitName: parsed.detectedUnitName,
      detectedProject: parsed.detectedProject,
      totalSalary: parsed.totalSalary,
      totalNetPayableSalary:
        'totalNetPayableSalary' in parsed
          ? parsed.totalNetPayableSalary
          : undefined,
      totalExtractedPt: parsed.totalExtractedPt,
      totalRows: parsed.totalRows,
      validCount: parsed.validRows.length,
      newCount,
      updateCount,
      errorCount: parsed.errors.length,
      duplicateCount: parsed.duplicateCount,
      invalidCount: parsed.invalidCount,
      validRows: parsed.validRows.map((row) => ({
        ...row,
        pan: maskPan(row.pan, auth.effectiveRole),
      })),
      errors: parsed.errors,
      errorReportCsv: parsed.errorReportCsv,
    };
  }

  async bulkUploadCsv(
    auth: AuthenticatedContext,
    unitId: string,
    csvText: string,
    fileBase64?: string,
    mode: 'UPSERT' | 'ADD_NEW_ONLY' | 'UPDATE_EXISTING_ONLY' = 'UPSERT',
  ) {
    this.assertUnitPermission(auth, 'EMPLOYEES_IMPORT');
    this.assertUnitScope(auth, unitId);
    const parsed = await this.parseBulkEmployees(unitId, {
      csvText,
      fileBase64,
    });
    const errors = [...parsed.errors];
    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const existingBanks =
      parsed.detectedFormat === 'PAYROLL_PT_SHEET'
        ? this.workflowPersistence
          ? await this.workflowPersistence.list<EmployeeBankProfile>('EMPLOYEE_BANK')
          : (this.storage.db.employeeBanks ??= [])
        : [];

    for (const row of parsed.validRows) {
      if (mode === 'ADD_NEW_ONLY' && row.mode === 'UPDATE') {
        skippedCount += 1;
        continue;
      }
      if (mode === 'UPDATE_EXISTING_ONLY' && row.mode === 'CREATE') {
        skippedCount += 1;
        continue;
      }
      const existing = row.existingId
        ? await this.persistence.findEmployee(row.existingId)
        : undefined;
      const employee: EmployeeRecord = existing
        ? {
            ...existing,
            empCode: row.empCode,
            name: row.name,
            email: row.email ?? existing.email,
            mobile: row.mobile ?? existing.mobile,
            gender: row.gender,
            address: row.address ?? existing.address,
            designation: row.designation ?? existing.designation,
            department: row.department ?? existing.department,
            payHeads: row.payHeads,
            exemptionCategory: row.exemptionCategory,
            history: [
              {
                at: new Date().toISOString(),
                by: auth.user.fullName,
                summary: 'Updated via bulk employee upload',
              },
              ...existing.history,
            ],
          }
        : {
            id: `EMP-${randomUUID()}`,
            unitId,
            empCode: row.empCode,
            name: row.name,
            email: row.email,
            mobile: row.mobile,
            gender: row.gender,
            pan: row.pan,
            address: row.address,
            designation: row.designation,
            department: row.department,
            joiningDate: row.joiningDate,
            payHeads: row.payHeads,
            exemptionCategory: row.exemptionCategory,
            status: 'ACTIVE',
            history: [
              {
                at: new Date().toISOString(),
                by: auth.user.fullName,
                summary: 'Imported via bulk employee upload',
              },
            ],
          };
      try {
        const savedEmp = await this.persistence.saveEmployee(employee);
        if (existing) updatedCount += 1;
        else importedCount += 1;
        if (
          parsed.detectedPeriod &&
          hasUnitPermission(auth.user, 'SALARY_MANAGE')
        ) {
          try {
            await this.upsertMonthlyPay(auth, {
              unitId,
              period: parsed.detectedPeriod,
              employeeId: savedEmp.id,
              payHeads: row.payHeads,
              lopDays: 'lopDays' in row && typeof row.lopDays === 'number' ? row.lopDays : 0,
              arrears: 0,
            });
          } catch {
            // Keep employee import atomic even if period is already locked
          }
        }
        if (parsed.detectedFormat === 'PAYROLL_PT_SHEET') {
          const bankRow = row as typeof row & {
            netPayableSalary?: number;
            payableDays?: number;
            pfDeduction?: number;
            esicDeduction?: number;
            bankAccountNo?: string;
            bankName?: string;
            ifscCode?: string;
            extractedPt?: number;
          };
          const profileId = `BANK-${savedEmp.id}`;
          const priorBank = existingBanks.find((b) => b.id === profileId);
          const nextProfile: EmployeeBankProfile = {
            id: profileId,
            unitId,
            employeeId: savedEmp.id,
            empCode: savedEmp.empCode,
            employeeName: savedEmp.name,
            bankAccountNo: bankRow.bankAccountNo ?? priorBank?.bankAccountNo,
            ifscCode: bankRow.ifscCode ?? priorBank?.ifscCode,
            bankName: bankRow.bankName ?? priorBank?.bankName,
            lastPeriod: parsed.detectedPeriod ?? priorBank?.lastPeriod,
            netPayableSalary:
              bankRow.netPayableSalary ?? priorBank?.netPayableSalary,
            payableDays: bankRow.payableDays ?? priorBank?.payableDays,
            pfDeduction: bankRow.pfDeduction ?? priorBank?.pfDeduction,
            esicDeduction: bankRow.esicDeduction ?? priorBank?.esicDeduction,
            extractedPt: bankRow.extractedPt ?? priorBank?.extractedPt,
            updatedAt: new Date().toISOString(),
          };
          if (this.workflowPersistence) {
            await this.workflowPersistence.upsert('EMPLOYEE_BANK', nextProfile);
          } else {
            const idxBank = existingBanks.findIndex((b) => b.id === profileId);
            if (idxBank >= 0) existingBanks[idxBank] = nextProfile;
            else existingBanks.unshift(nextProfile);
            this.storage.save();
          }
        }
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error.code === '23505' || error.code === '23503')
        ) {
          errors.push({
            row: row.row,
            empCode: row.empCode,
            name: row.name,
            error: 'Employee conflicts with an existing database record',
            kind: 'DUPLICATE',
          });
          continue;
        }
        throw error;
      }
    }

    const totalSaved = importedCount + updatedCount;
    if (totalSaved > 0) {
      const notif: NotificationItem = {
        id: `NOTIF-${randomUUID()}`,
        unitId,
        targetRole: 'UNIT',
        channel: 'IN_APP',
        titleEn: 'Employee Master Import Completed',
        titleGu: 'કર્મચારી માસ્ટર આયાત પૂર્ણ',
        bodyEn: `${auth.user.fullName} imported ${importedCount} new and updated ${updatedCount} existing employees (${skippedCount} skipped, ${errors.length} failed).`,
        bodyGu: `${importedCount} નવા અને ${updatedCount} અપડેટ કર્મચારીઓ સાચવાયા.`,
        deliveryStatus: 'DELIVERED',
        recordRef: unitId,
        read: false,
        createdAt: new Date().toISOString(),
      };
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('NOTIFICATION', notif);
      } else {
        this.storage.db.notifications.unshift(notif);
        this.storage.save();
      }
    }

    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'EMPLOYEE_BULK_UPLOAD',
      entityType: 'EmployeeRecord',
      entityId: unitId,
      summary: `Bulk employee upload (${mode}) for ${unitId}: ${importedCount} added, ${updatedCount} updated, ${skippedCount} skipped, ${errors.length} errors`,
    });
    const errorReportCsv =
      errors.length > 0
        ? [
            'Row,EmpCode,Name,Type,Error',
            ...errors.map(
              (error) =>
                `${error.row},"${error.empCode}","${error.name ?? '-'}",${error.kind},"${error.error.replace(/"/g, '""')}"`,
            ),
          ].join('\n')
        : '';
    return {
      detectedFormat: parsed.detectedFormat,
      detectedPeriod: parsed.detectedPeriod,
      totalExtractedPt: parsed.totalExtractedPt,
      totalRows: parsed.totalRows,
      importedCount,
      updatedCount,
      skippedCount,
      failedCount: errors.length,
      errorCount: errors.length,
      duplicateCount: errors.filter((e) => e.kind === 'DUPLICATE').length,
      invalidCount: errors.filter((e) => e.kind === 'INVALID').length,
      errors,
      errorReportCsv,
    };
  }

  async upsertMonthlyPay(
    auth: AuthenticatedContext,
    body: {
      unitId: string;
      period: string;
      financialYear?: string;
      employeeId: string;
      payHeads?: Partial<EmployeeRecord['payHeads']>;
      lopDays: number;
      arrears: number;
      exemptionCode?: string;
      exemptionDocRef?: string;
      createOnly?: boolean;
    },
  ): Promise<EmployeeMonthlyPay> {
    this.assertUnitPermission(auth, 'SALARY_MANAGE');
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

    const submissions = this.workflowPersistence
      ? await this.workflowPersistence.list<HrPtSubmissionRecord>('HR_PT_SUBMISSION')
      : this.storage.db.hrPtSubmissions;
    const lockedSubmission = submissions.find(
      (s) =>
        s.unitId === body.unitId &&
        s.period === body.period &&
        ['SUBMITTED', 'PENDING_UNIT_ADMIN', 'UNDER_REVIEW', 'APPROVED', 'PAYMENT_PENDING', 'PAYMENT_INITIATED', 'PAID'].includes(s.status),
    );
    if (lockedSubmission) {
      throw new ConflictException(
        `Period ${body.period} salary records are locked by ${lockedSubmission.submissionNo} (${lockedSubmission.status}). Create a statement revision before modifying historical salary.`,
      );
    }

    const existingList = await this.persistence.getMonthlyPays(
      body.unitId,
      body.period,
      body.employeeId,
    );
    if (body.createOnly && existingList.length > 0) {
      throw new ConflictException(
        `Monthly salary record already exists for ${body.period}. Use update mode to revise it.`,
      );
    }

    const employee = await this.persistence.findEmployee(body.employeeId);
    if (!employee || employee.unitId !== body.unitId) {
      throw new NotFoundException('Employee not found in unit');
    }
    const prior = existingList[0];
    const effectivePayHeads: EmployeeRecord['payHeads'] = {
      basic: body.payHeads?.basic ?? prior?.basicPay ?? employee.payHeads.basic,
      da: body.payHeads?.da ?? prior?.daPay ?? employee.payHeads.da,
      hra: body.payHeads?.hra ?? prior?.hraPay ?? employee.payHeads.hra,
      bonus: body.payHeads?.bonus ?? prior?.bonusPay ?? employee.payHeads.bonus,
      otherAllowance:
        body.payHeads?.otherAllowance ??
        prior?.otherAllowancePay ??
        employee.payHeads.otherAllowance,
    };
    this.assertPayHeads(effectivePayHeads);

    const rule = await this.engine.selectRuleVersion(body.period);
    const totalDays = this.engine.getDaysInMonth(body.period);
    const calc = this.engine.calculateEmployee(
      {
        employeeId: employee.id,
        empCode: employee.empCode,
        name: employee.name,
        gender: employee.gender,
        payHeads: effectivePayHeads,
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
    const [yr, mo] = body.period.split('-').map(Number);
    const fyStart = mo >= 4 ? yr : yr - 1;
    const financialYear =
      body.financialYear?.trim() ||
      `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
    const totalSalary =
      effectivePayHeads.basic +
      effectivePayHeads.da +
      effectivePayHeads.hra +
      effectivePayHeads.bonus +
      effectivePayHeads.otherAllowance +
      body.arrears;

    const saved = await this.persistence.upsertMonthlyPay({
      id: prior?.id ?? `MP-${randomUUID()}`,
      unitId: body.unitId,
      period: body.period,
      financialYear,
      employeeId: body.employeeId,
      basicPay: effectivePayHeads.basic,
      daPay: effectivePayHeads.da,
      hraPay: effectivePayHeads.hra,
      bonusPay: effectivePayHeads.bonus,
      otherAllowancePay: effectivePayHeads.otherAllowance,
      totalSalary,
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
      createdBy: prior?.createdBy ?? auth.user.fullName,
      updatedBy: auth.user.fullName,
    });
    await this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: prior ? 'MONTHLY_SALARY_UPDATED' : 'MONTHLY_SALARY_CREATED',
      entityType: 'EmployeeMonthlyPay',
      entityId: saved.id,
      summary: `${prior ? 'Updated' : 'Recorded'} monthly salary for ${employee.empCode} (${body.period}): total ₹${totalSalary}, PT ₹${calc.computedPt}`,
    });
    return saved;
  }

  async listMonthlyPays(
    auth: AuthenticatedContext,
    unitId: string,
    period?: string,
    employeeId?: string,
  ) {
    this.assertUnitScope(auth, unitId);
    return this.persistence.getMonthlyPays(unitId, period, employeeId);
  }
}
