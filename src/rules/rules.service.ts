import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import { assertMakerChecker } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type { RuleVersion, UserAccount } from '../common/types.js';
import { EngineService } from '../engine/engine.service.js';
import { EmployeePersistenceService } from '../employees/employee-persistence.service.js';
import { RulePersistenceService } from './rule-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';

export interface ProposeRuleDto {
  version: string;
  effectiveFrom: string;
  annualCap: number;
  partMonthMinDays: number;
  roundingMode: RuleVersion['roundingMode'];
  slabs: RuleVersion['slabs'];
  payHeads?: RuleVersion['payHeads'];
  exemptions?: RuleVersion['exemptions'];
  dueDates?: RuleVersion['dueDates'];
  lateFeeInterest?: RuleVersion['lateFeeInterest'];
  formChallanCodes?: RuleVersion['formChallanCodes'];
  riskRules?: RuleVersion['riskRules'];
  changeNote: string;
}

@Injectable()
export class RulesService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly engine: EngineService,
    @Optional()
    private readonly employeePersistence?: EmployeePersistenceService,
    @Optional()
    private readonly rulePersistence?: RulePersistenceService,
    @Optional()
    private readonly masterPersistence?: GidcMasterPersistenceService,
  ) {
    assertProductionDependencies('RulesService', {
      rulePersistence,
      masterPersistence,
      employeePersistence,
    });
  }

  async listRules(): Promise<RuleVersion[]> {
    if (this.rulePersistence) return this.rulePersistence.list();
    return this.storage.db.ruleVersions;
  }

  getActiveRule(period = '2026-12'): Promise<RuleVersion> {
    return this.engine.selectRuleVersion(period);
  }

  async proposeRuleVersion(
    dto: ProposeRuleDto,
    actor: UserAccount,
  ): Promise<RuleVersion> {
    this.validateProposal(dto);
    const active = await this.getActiveRule();
    const id = `RULE-${randomUUID()}`;
    const draft: RuleVersion = {
      id,
      version: dto.version,
      effectiveFrom: dto.effectiveFrom,
      status: 'PENDING_APPROVAL',
      annualCap: dto.annualCap,
      partMonthMinDays: dto.partMonthMinDays,
      roundingMode: dto.roundingMode ?? active.roundingMode,
      slabs: dto.slabs,
      payHeads: dto.payHeads ?? active.payHeads,
      exemptions: dto.exemptions ?? active.exemptions,
      dueDates: dto.dueDates ?? active.dueDates,
      lateFeeInterest: dto.lateFeeInterest ?? active.lateFeeInterest,
      formChallanCodes: dto.formChallanCodes ?? active.formChallanCodes,
      riskRules: dto.riskRules ?? active.riskRules,
      preparedBy: actor.id,
      preparedAt: new Date().toISOString(),
      changeNote: dto.changeNote,
    };

    if (this.rulePersistence) {
      await this.rulePersistence.save(draft);
    } else {
      this.storage.db.ruleVersions.unshift(draft);
      this.storage.save();
    }

    await this.audit.log({
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      action: 'RULE_VERSION_PROPOSED',
      entityType: 'RuleVersion',
      entityId: draft.id,
      summary: `Proposed rule ${draft.version} effective ${draft.effectiveFrom}: ${draft.changeNote}`,
      source: 'RULE_STUDIO',
    });

    return draft;
  }

  private validateProposal(dto: ProposeRuleDto): void {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('A rule proposal is required.');
    }
    if (
      typeof dto.version !== 'string' ||
      !dto.version.trim() ||
      dto.version.length > 100
    ) {
      throw new BadRequestException('Rule version label is required and must be at most 100 characters.');
    }
    if (typeof dto.effectiveFrom !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(dto.effectiveFrom)) {
      throw new BadRequestException('effectiveFrom must be a valid YYYY-MM-DD date.');
    }
    const effectiveDate = new Date(`${dto.effectiveFrom}T00:00:00Z`);
    if (
      Number.isNaN(effectiveDate.getTime()) ||
      effectiveDate.toISOString().slice(0, 10) !== dto.effectiveFrom
    ) {
      throw new BadRequestException('effectiveFrom must be a valid YYYY-MM-DD date.');
    }
    if (typeof dto.changeNote !== 'string' || !dto.changeNote.trim()) {
      throw new BadRequestException('A change note is required for every rule proposal.');
    }
    if (
      !Number.isFinite(dto.annualCap) ||
      dto.annualCap < 0 ||
      !Number.isInteger(dto.partMonthMinDays) ||
      dto.partMonthMinDays < 0 ||
      dto.partMonthMinDays > 31 ||
      !['NEAREST_RUPEE', 'FLOOR', 'CEIL'].includes(dto.roundingMode) ||
      !Array.isArray(dto.slabs) ||
      dto.slabs.length === 0
    ) {
      throw new BadRequestException('Rule cap, part-month threshold, and slabs must be valid.');
    }
    const allowedCategories = new Set([
      'PTRC_SALARIED',
      'PTEC_DIRECTOR',
      'PTEC_PARTNER',
      'PTEC_SELF_EMPLOYED',
    ]);
    const allowedGenders = new Set(['ALL', 'MALE', 'FEMALE']);
    if (
      dto.slabs.some(
        (slab) =>
          !slab ||
          typeof slab !== 'object' ||
          typeof slab.category !== 'string' ||
          typeof slab.gender !== 'string',
      )
    ) {
      throw new BadRequestException('Every rule slab must include a valid category and gender.');
    }
    const slabIds = new Set<string>();
    const ranges = [...dto.slabs].sort((a, b) => a.category.localeCompare(b.category) ||
      a.gender.localeCompare(b.gender) || a.lowerLimit - b.lowerLimit);
    for (let index = 0; index < ranges.length; index += 1) {
      const slab = ranges[index];
      if (
        typeof slab.id !== 'string' ||
        !slab.id.trim() ||
        slabIds.has(slab.id) ||
        !allowedCategories.has(slab.category) ||
        !allowedGenders.has(slab.gender) ||
        !Number.isFinite(slab.lowerLimit) ||
        !Number.isFinite(slab.upperLimit) ||
        !Number.isFinite(slab.monthlyTax) ||
        slab.lowerLimit < 0 ||
        slab.upperLimit <= slab.lowerLimit ||
        slab.monthlyTax < 0 ||
        (slab.annualFixedTax !== undefined &&
          (!Number.isFinite(slab.annualFixedTax) || slab.annualFixedTax < 0))
      ) {
        throw new BadRequestException(`Rule slab ${slab.id} contains invalid boundaries or tax amounts.`);
      }
      slabIds.add(slab.id);
      if (
        slab.specialMonth !== undefined &&
        (!Number.isInteger(slab.specialMonth) ||
          slab.specialMonth < 1 ||
          slab.specialMonth > 12)
      ) {
        throw new BadRequestException(`Rule slab ${slab.id} has an invalid special month.`);
      }
      if (
        slab.specialMonthTax !== undefined &&
        (!Number.isFinite(slab.specialMonthTax) || slab.specialMonthTax < 0)
      ) {
        throw new BadRequestException(`Rule slab ${slab.id} has an invalid special-month tax.`);
      }
      const previous = ranges[index - 1];
      if (
        previous &&
        previous.category === slab.category &&
        previous.gender === slab.gender &&
        previous.upperLimit >= slab.lowerLimit
      ) {
        throw new BadRequestException(
          `Rule slabs ${previous.id} and ${slab.id} overlap for ${slab.category}/${slab.gender}.`,
        );
      }
    }
    for (const [label, rows] of [
      ['pay heads', dto.payHeads],
      ['exemptions', dto.exemptions],
      ['due dates', dto.dueDates],
      ['risk rules', dto.riskRules],
    ] as const) {
      if (
        rows !== undefined &&
        (!Array.isArray(rows) ||
          rows.some((row) => !row || typeof row !== 'object'))
      ) {
        throw new BadRequestException(`Rule ${label} must be an array.`);
      }
    }
    for (const dueDate of dto.dueDates ?? []) {
      if (
        !Number.isInteger(dueDate.dueDayOfMonth) ||
        dueDate.dueDayOfMonth < 1 ||
        dueDate.dueDayOfMonth > 31 ||
        !Number.isInteger(dueDate.graceDays) ||
        dueDate.graceDays < 0 ||
        (dueDate.annualDueMonth !== undefined &&
          (!Number.isInteger(dueDate.annualDueMonth) ||
            dueDate.annualDueMonth < 1 ||
            dueDate.annualDueMonth > 12))
      ) {
        throw new BadRequestException('Rule due-date configuration is invalid.');
      }
    }
    if (dto.lateFeeInterest) {
      const { lateFeeRate, lateFeeMin, lateFeeMax, interestRatePercentPerMonth } =
        dto.lateFeeInterest;
      if (
        ![lateFeeRate, lateFeeMin, lateFeeMax, interestRatePercentPerMonth].every(
          (amount) => Number.isFinite(amount) && amount >= 0,
        ) ||
        lateFeeMin > lateFeeMax
      ) {
        throw new BadRequestException('Rule late-fee and interest configuration is invalid.');
      }
    }
  }

  /**
   * 5.4: Retrospective rule change: impact simulated on past periods before approval,
   * with adjustment entries and no editing of history.
   */
  async simulateImpact(ruleId: string) {
    const candidate = this.rulePersistence
      ? await this.rulePersistence.find(ruleId)
      : this.storage.db.ruleVersions.find((r) => r.id === ruleId);
    if (!candidate) {
      throw new NotFoundException(`Rule version ${ruleId} not found`);
    }

    const units = this.masterPersistence
      ? await this.masterPersistence.listActiveUnits()
      : this.storage.db.units.filter((u) => u.status === 'ACTIVE');
    if (!this.employeePersistence) {
      throw new Error('PostgreSQL employee persistence is unavailable.');
    }
    const employeePersistence = this.employeePersistence;
    const unitImpacts = await Promise.all(
      units.map(async (unit) => {
        const unitEmployees = (
          await employeePersistence.listEmployees([unit.id])
        ).filter((employee) => employee.status === 'ACTIVE');
        const calcInputs = unitEmployees.map((employee) => ({
          employeeId: employee.id,
          empCode: employee.empCode,
          name: employee.name,
          gender: employee.gender,
          payHeads: employee.payHeads,
          exemptionCode: employee.exemptionCategory,
          exemptionDocRef: employee.exemptionDocRef,
          joiningDate: employee.joiningDate,
          leavingDate: employee.leavingDate,
        }));

        const baseline = await this.engine.calculateUnitReturn({
          period: '2026-10',
          ruleVersionId: (await this.getActiveRule('2026-10')).id,
          employees: calcInputs,
        });

        const simulated = await this.engine.calculateUnitReturn({
          period: '2026-10',
          ruleVersionId: candidate.id,
          employees: calcInputs,
        });

        return {
          unitId: unit.id,
          gidcUnitId: unit.gidcUnitId,
          unitName: unit.name,
          employeeCount: unitEmployees.length,
          baselineTax: baseline.grossPtTax,
          simulatedTax: simulated.grossPtTax,
          delta: simulated.grossPtTax - baseline.grossPtTax,
        };
      }),
    );

    const totalBaseline = unitImpacts.reduce((s, u) => s + u.baselineTax, 0);
    const totalSimulated = unitImpacts.reduce((s, u) => s + u.simulatedTax, 0);

    return {
      ruleId: candidate.id,
      version: candidate.version,
      effectiveFrom: candidate.effectiveFrom,
      totalBaselineTax: totalBaseline,
      totalSimulatedTax: totalSimulated,
      netDelta: totalSimulated - totalBaseline,
      unitImpacts,
    };
  }

  async decideRuleVersion(
    ruleId: string,
    decision: 'APPROVE' | 'REJECT',
    actor: UserAccount,
  ): Promise<RuleVersion> {
    const target = this.rulePersistence
      ? await this.rulePersistence.find(ruleId)
      : this.storage.db.ruleVersions.find((r) => r.id === ruleId);
    if (!target) {
      throw new NotFoundException(`Rule version ${ruleId} not found`);
    }
    if (target.status !== 'PENDING_APPROVAL') {
      throw new BadRequestException(
        `Rule ${ruleId} is already ${target.status}`,
      );
    }

    try {
      assertMakerChecker(
        target.preparedBy,
        actor.id,
        `RuleVersion ${target.version}`,
      );
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Maker-checker violation',
      );
    }

    if (this.rulePersistence) {
      const decided = await this.rulePersistence.decide(ruleId, decision, actor.id);
      await this.audit.log({
        actorId: actor.id,
        actorName: actor.fullName,
        actorRole: actor.role,
        action: decision === 'REJECT' ? 'RULE_VERSION_REJECTED' : 'RULE_VERSION_APPROVED',
        entityType: 'RuleVersion',
        entityId: decided.id,
        summary: `${decision === 'REJECT' ? 'Rejected' : 'Approved and activated'} rule ${decided.version} effective ${decided.effectiveFrom}`,
        source: 'RULE_STUDIO',
      });
      return decided;
    }

    if (decision === 'REJECT') {
      target.status = 'REJECTED';
      target.approvedBy = actor.id;
      target.approvedAt = new Date().toISOString();
      this.storage.save();
      await this.audit.log({
        actorId: actor.id,
        actorName: actor.fullName,
        actorRole: actor.role,
        action: 'RULE_VERSION_REJECTED',
        entityType: 'RuleVersion',
        entityId: target.id,
        summary: `Rejected rule proposal ${target.version}`,
        source: 'RULE_STUDIO',
      });
      return target;
    }

    // Archive existing active rule that overlaps
    for (const r of this.storage.db.ruleVersions) {
      if (r.id !== target.id && r.status === 'ACTIVE') {
        r.status = 'ARCHIVED';
        if (!r.effectiveTo) {
          r.effectiveTo = target.effectiveFrom;
        }
      }
    }

    target.status = 'ACTIVE';
    target.approvedBy = actor.id;
    target.approvedAt = new Date().toISOString();
    this.storage.save();

    await this.audit.log({
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      action: 'RULE_VERSION_APPROVED',
      entityType: 'RuleVersion',
      entityId: target.id,
      summary: `Approved & activated rule ${target.version} (effective ${target.effectiveFrom})`,
      source: 'RULE_STUDIO',
    });

    return target;
  }
}
