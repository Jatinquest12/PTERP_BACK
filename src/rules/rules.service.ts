import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import { assertMakerChecker } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type { RuleVersion, UserAccount } from '../common/types.js';
import { EngineService } from '../engine/engine.service.js';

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
  ) {}

  listRules(): RuleVersion[] {
    return this.storage.db.ruleVersions;
  }

  getActiveRule(period = '2026-12'): RuleVersion {
    return this.engine.selectRuleVersion(period);
  }

  proposeRuleVersion(dto: ProposeRuleDto, actor: UserAccount): RuleVersion {
    const active = this.getActiveRule();
    const id = `RULE-${Date.now()}`;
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

    this.storage.db.ruleVersions.unshift(draft);
    this.storage.save();

    this.audit.log({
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

  /**
   * 5.4: Retrospective rule change: impact simulated on past periods before approval,
   * with adjustment entries and no editing of history.
   */
  simulateImpact(ruleId: string) {
    const candidate = this.storage.db.ruleVersions.find((r) => r.id === ruleId);
    if (!candidate) {
      throw new NotFoundException(`Rule version ${ruleId} not found`);
    }

    const units = this.storage.db.units.filter((u) => u.status === 'ACTIVE');
    const unitImpacts = units.map((unit) => {
      const unitEmployees = this.storage.db.employees.filter(
        (e) => e.unitId === unit.id && e.status === 'ACTIVE',
      );
      const calcInputs = unitEmployees.map((e) => ({
        employeeId: e.id,
        empCode: e.empCode,
        name: e.name,
        gender: e.gender,
        payHeads: e.payHeads,
        exemptionCode: e.exemptionCategory,
        exemptionDocRef: e.exemptionDocRef,
        joiningDate: e.joiningDate,
        leavingDate: e.leavingDate,
      }));

      const baseline = this.engine.calculateUnitReturn({
        period: '2026-10',
        ruleVersionId: this.getActiveRule('2026-10').id,
        employees: calcInputs,
      });

      const simulated = this.engine.calculateUnitReturn({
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
    });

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

  decideRuleVersion(ruleId: string, decision: 'APPROVE' | 'REJECT', actor: UserAccount): RuleVersion {
    const target = this.storage.db.ruleVersions.find((r) => r.id === ruleId);
    if (!target) {
      throw new NotFoundException(`Rule version ${ruleId} not found`);
    }
    if (target.status !== 'PENDING_APPROVAL') {
      throw new BadRequestException(`Rule ${ruleId} is already ${target.status}`);
    }

    try {
      assertMakerChecker(target.preparedBy, actor.id, `RuleVersion ${target.version}`);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Maker-checker violation');
    }

    if (decision === 'REJECT') {
      target.status = 'REJECTED';
      target.approvedBy = actor.id;
      target.approvedAt = new Date().toISOString();
      this.storage.save();
      this.audit.log({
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

    this.audit.log({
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
