import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  decryptPan,
  encryptPan,
  fingerprintPan,
} from '../database/pan-crypto.js';
import {
  employeeHistory,
  employeeRecords,
  monthlyPays,
  schema,
} from '../database/schema.js';
import type { EmployeeMonthlyPay, EmployeeRecord } from '../common/types.js';

type EmployeeWrite = Omit<EmployeeRecord, 'duplicatePanFlag'>;

@Injectable()
export class EmployeePersistenceService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async listEmployees(unitIds?: string[]): Promise<EmployeeRecord[]> {
    if (unitIds && unitIds.length === 0) return [];
    const rows = await this.database
      .select()
      .from(employeeRecords)
      .where(unitIds ? inArray(employeeRecords.unitId, unitIds) : undefined)
      .orderBy(employeeRecords.unitId, employeeRecords.empCode);
    if (rows.length === 0) return [];

    const ids = rows.map((row) => row.id);
    const fingerprints = [...new Set(rows.map((row) => row.panFingerprint))];
    const [histories, matchingPans] = await Promise.all([
      this.database
        .select()
        .from(employeeHistory)
        .where(inArray(employeeHistory.employeeId, ids))
        .orderBy(desc(employeeHistory.occurredAt)),
      this.database
        .select({
          unitId: employeeRecords.unitId,
          panFingerprint: employeeRecords.panFingerprint,
        })
        .from(employeeRecords)
        .where(
          and(
            inArray(employeeRecords.panFingerprint, fingerprints),
            eq(employeeRecords.status, 'ACTIVE'),
          ),
        ),
    ]);
    const historiesByEmployee = new Map<string, EmployeeRecord['history']>();
    for (const history of histories) {
      const current = historiesByEmployee.get(history.employeeId) ?? [];
      current.push({
        at: history.occurredAt.toISOString(),
        by: history.changedBy,
        summary: history.summary,
      });
      historiesByEmployee.set(history.employeeId, current);
    }

    return rows.map((row) => {
      const otherUnitIds = [
        ...new Set(
          matchingPans
            .filter(
              (match) =>
                match.panFingerprint === row.panFingerprint &&
                match.unitId !== row.unitId,
            )
            .map((match) => match.unitId),
        ),
      ];
      return {
        id: row.id,
        unitId: row.unitId,
        empCode: row.empCode,
        name: row.name,
        gender: row.gender as EmployeeRecord['gender'],
        pan: decryptPan(row.panEncrypted),
        joiningDate: row.joiningDate,
        leavingDate: row.leavingDate ?? undefined,
        payHeads: {
          basic: row.basicPay,
          da: row.daPay,
          hra: row.hraPay,
          bonus: row.bonusPay,
          otherAllowance: row.otherAllowancePay,
        },
        exemptionCategory: row.exemptionCategory,
        exemptionDocRef: row.exemptionDocRef ?? undefined,
        status: row.status as EmployeeRecord['status'],
        duplicatePanFlag:
          otherUnitIds.length > 0 ? { flagged: true, otherUnitIds } : undefined,
        history: historiesByEmployee.get(row.id) ?? [],
      };
    });
  }

  async findEmployee(id: string): Promise<EmployeeRecord | undefined> {
    const [row] = await this.database
      .select({ unitId: employeeRecords.unitId })
      .from(employeeRecords)
      .where(eq(employeeRecords.id, id))
      .limit(1);
    if (!row) return undefined;
    return (await this.listEmployees([row.unitId])).find(
      (employee) => employee.id === id,
    );
  }

  async findActiveDuplicate(
    unitId: string,
    pan: string,
  ): Promise<EmployeeRecord | undefined> {
    const fingerprint = fingerprintPan(pan);
    const [row] = await this.database
      .select({ id: employeeRecords.id })
      .from(employeeRecords)
      .where(
        and(
          eq(employeeRecords.unitId, unitId),
          eq(employeeRecords.panFingerprint, fingerprint),
          eq(employeeRecords.status, 'ACTIVE'),
        ),
      )
      .limit(1);
    return row ? this.findEmployee(row.id) : undefined;
  }

  async findByUnitPan(
    unitId: string,
    pan: string,
  ): Promise<EmployeeRecord | undefined> {
    const fingerprint = fingerprintPan(pan);
    const [row] = await this.database
      .select({ id: employeeRecords.id })
      .from(employeeRecords)
      .where(
        and(
          eq(employeeRecords.unitId, unitId),
          eq(employeeRecords.panFingerprint, fingerprint),
        ),
      )
      .limit(1);
    return row ? this.findEmployee(row.id) : undefined;
  }

  async saveEmployee(employee: EmployeeWrite): Promise<EmployeeRecord> {
    await this.database.transaction(async (transaction) => {
      await transaction
        .insert(employeeRecords)
        .values({
          id: employee.id,
          unitId: employee.unitId,
          empCode: employee.empCode,
          name: employee.name,
          gender: employee.gender,
          panEncrypted: encryptPan(employee.pan),
          panFingerprint: fingerprintPan(employee.pan),
          joiningDate: employee.joiningDate,
          leavingDate: employee.leavingDate ?? null,
          basicPay: employee.payHeads.basic,
          daPay: employee.payHeads.da,
          hraPay: employee.payHeads.hra,
          bonusPay: employee.payHeads.bonus,
          otherAllowancePay: employee.payHeads.otherAllowance,
          exemptionCategory: employee.exemptionCategory,
          exemptionDocRef: employee.exemptionDocRef ?? null,
          status: employee.status,
        })
        .onConflictDoUpdate({
          target: employeeRecords.id,
          set: {
            unitId: employee.unitId,
            empCode: employee.empCode,
            name: employee.name,
            gender: employee.gender,
            panEncrypted: encryptPan(employee.pan),
            panFingerprint: fingerprintPan(employee.pan),
            joiningDate: employee.joiningDate,
            leavingDate: employee.leavingDate ?? null,
            basicPay: employee.payHeads.basic,
            daPay: employee.payHeads.da,
            hraPay: employee.payHeads.hra,
            bonusPay: employee.payHeads.bonus,
            otherAllowancePay: employee.payHeads.otherAllowance,
            exemptionCategory: employee.exemptionCategory,
            exemptionDocRef: employee.exemptionDocRef ?? null,
            status: employee.status,
            updatedAt: new Date(),
          },
        });
      await transaction
        .delete(employeeHistory)
        .where(eq(employeeHistory.employeeId, employee.id));
      if (employee.history.length > 0) {
        await transaction.insert(employeeHistory).values(
          employee.history.map((item) => ({
            employeeId: employee.id,
            occurredAt: new Date(item.at),
            changedBy: item.by,
            summary: item.summary,
          })),
        );
      }
    });
    const saved = await this.findEmployee(employee.id);
    if (!saved) throw new Error(`Employee ${employee.id} was not persisted.`);
    return saved;
  }

  async getMonthlyPays(
    unitId: string,
    period: string,
  ): Promise<EmployeeMonthlyPay[]> {
    const rows = await this.database
      .select()
      .from(monthlyPays)
      .where(
        and(eq(monthlyPays.unitId, unitId), eq(monthlyPays.period, period)),
      );
    return rows.map((row) => ({
      id: row.id,
      unitId: row.unitId,
      period: row.period,
      employeeId: row.employeeId,
      grossPay: row.grossPay,
      ptLiablePay: row.ptLiablePay,
      arrears: row.arrears,
      lopDays: row.lopDays,
      totalDaysInMonth: row.totalDaysInMonth,
      exemptionCode: row.exemptionCode,
      exemptionDocRef: row.exemptionDocRef ?? undefined,
      computedPt: row.computedPt,
      ruleVersionUsed: row.ruleVersionUsed,
      calculationTrace: row.calculationTrace,
    }));
  }

  async upsertMonthlyPay(
    entry: EmployeeMonthlyPay,
  ): Promise<EmployeeMonthlyPay> {
    await this.database
      .insert(monthlyPays)
      .values({
        ...entry,
        exemptionDocRef: entry.exemptionDocRef ?? null,
      })
      .onConflictDoUpdate({
        target: [
          monthlyPays.unitId,
          monthlyPays.period,
          monthlyPays.employeeId,
        ],
        set: {
          grossPay: entry.grossPay,
          ptLiablePay: entry.ptLiablePay,
          arrears: entry.arrears,
          lopDays: entry.lopDays,
          totalDaysInMonth: entry.totalDaysInMonth,
          exemptionCode: entry.exemptionCode,
          exemptionDocRef: entry.exemptionDocRef ?? null,
          computedPt: entry.computedPt,
          ruleVersionUsed: entry.ruleVersionUsed,
          calculationTrace: entry.calculationTrace,
          updatedAt: new Date(),
        },
      });
    const [row] = await this.database
      .select()
      .from(monthlyPays)
      .where(
        and(
          eq(monthlyPays.unitId, entry.unitId),
          eq(monthlyPays.period, entry.period),
          eq(monthlyPays.employeeId, entry.employeeId),
        ),
      )
      .limit(1);
    if (!row) throw new Error('Monthly payroll record was not persisted.');
    return {
      id: row.id,
      unitId: row.unitId,
      period: row.period,
      employeeId: row.employeeId,
      grossPay: row.grossPay,
      ptLiablePay: row.ptLiablePay,
      arrears: row.arrears,
      lopDays: row.lopDays,
      totalDaysInMonth: row.totalDaysInMonth,
      exemptionCode: row.exemptionCode,
      exemptionDocRef: row.exemptionDocRef ?? undefined,
      computedPt: row.computedPt,
      ruleVersionUsed: row.ruleVersionUsed,
      calculationTrace: row.calculationTrace,
    };
  }
}
