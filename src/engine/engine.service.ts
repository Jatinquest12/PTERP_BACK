import { Injectable } from '@nestjs/common';
import { StorageService } from '../common/storage.service.js';
import type { RuleVersion } from '../common/types.js';

export interface EmployeeCalcInput {
  employeeId?: string;
  empCode?: string;
  name: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER';
  category?: 'PTRC_SALARIED' | 'PTEC_DIRECTOR' | 'PTEC_PARTNER' | 'PTEC_SELF_EMPLOYED';
  payHeads: {
    basic: number;
    da: number;
    hra: number;
    bonus: number;
    otherAllowance: number;
  };
  arrears?: number;
  lopDays?: number;
  totalDaysInMonth?: number;
  joiningDate?: string;
  leavingDate?: string;
  exemptionCode?: string;
  exemptionDocRef?: string;
  ytdTaxPaid?: number;
}

export interface UnitCalcRequest {
  period: string; // YYYY-MM
  ruleVersionId?: string;
  creditBroughtForward?: number;
  filingDate?: string; // YYYY-MM-DD
  employees: EmployeeCalcInput[];
}

export interface EmployeeCalcResult {
  employeeId?: string;
  empCode?: string;
  name: string;
  grossMonthlyPay: number;
  ptLiablePay: number;
  computedPt: number;
  ruleVersionId: string;
  trace: string[];
}

export interface UnitCalcResult {
  period: string;
  ruleVersionId: string;
  ruleVersionLabel: string;
  employeeCount: number;
  exemptCount: number;
  grossPtTax: number;
  creditBroughtForward: number;
  creditUsed: number;
  creditRemaining: number;
  lateFee: number;
  interest: number;
  netPayable: number;
  formulaSummary: string;
  employees: EmployeeCalcResult[];
}

export interface TestPackCaseResult {
  id: string;
  name: string;
  description: string;
  expectedAmount: number;
  actualAmount: number;
  passed: boolean;
  trace: string[];
}

@Injectable()
export class EngineService {
  constructor(private readonly storage: StorageService) {}

  getLastDayOfPeriod(period: string): string {
    const [yStr, mStr] = period.split('-');
    const year = Number(yStr) || 2026;
    const month = Number(mStr) || 12;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  }

  getDaysInMonth(period: string): number {
    const [yStr, mStr] = period.split('-');
    const year = Number(yStr) || 2026;
    const month = Number(mStr) || 12;
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  selectRuleVersion(period: string, explicitRuleId?: string): RuleVersion {
    const rules = this.storage.db.ruleVersions;
    if (explicitRuleId) {
      const found = rules.find((r) => r.id === explicitRuleId);
      if (found) return found;
    }

    const targetDate = this.getLastDayOfPeriod(period);
    const activeCandidates = rules
      .filter(
        (r) =>
          (r.status === 'ACTIVE' || r.status === 'ARCHIVED') &&
          r.effectiveFrom <= targetDate &&
          (!r.effectiveTo || r.effectiveTo >= targetDate),
      )
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));

    if (activeCandidates.length > 0) {
      return activeCandidates[0];
    }

    const fallback = rules.find((r) => r.status === 'ACTIVE') ?? rules[0];
    if (!fallback) {
      throw new Error('No PT rule table configured in system');
    }
    return fallback;
  }

  private roundAmount(val: number, mode: RuleVersion['roundingMode']): number {
    if (mode === 'FLOOR') return Math.floor(val);
    if (mode === 'CEIL') return Math.ceil(val);
    return Math.round(val);
  }

  calculateEmployee(
    emp: EmployeeCalcInput,
    period: string,
    rule: RuleVersion,
  ): EmployeeCalcResult {
    const trace: string[] = [];
    const monthNum = Number(period.split('-')[1]) || 1;
    const totalDays = emp.totalDaysInMonth ?? this.getDaysInMonth(period);

    // Step 1: Rule version selected
    trace.push(`1. Rule selected: ${rule.version} (effective ${rule.effectiveFrom})`);

    // Step 2: Total PT-liable pay heads
    const liableMap = new Map(rule.payHeads.map((h) => [h.code, h.ptLiable]));
    const rawHeads: Array<[string, number]> = [
      ['BASIC', emp.payHeads.basic || 0],
      ['DA', emp.payHeads.da || 0],
      ['HRA', emp.payHeads.hra || 0],
      ['BONUS', emp.payHeads.bonus || 0],
      ['OTHER', emp.payHeads.otherAllowance || 0],
    ];

    let grossMonthlyPay = 0;
    let liableBasePay = 0;
    for (const [code, amount] of rawHeads) {
      grossMonthlyPay += amount;
      if (liableMap.get(code) ?? true) {
        liableBasePay += amount;
      }
    }

    const lopDays = Math.max(0, Math.min(totalDays, emp.lopDays ?? 0));
    const arrears = emp.arrears ?? 0;
    const lopAdjusted = lopDays > 0 ? (liableBasePay * (totalDays - lopDays)) / totalDays : liableBasePay;
    const ptLiablePay = this.roundAmount(lopAdjusted + arrears, rule.roundingMode);
    trace.push(
      `2. PT-liable pay: base ₹${liableBasePay}, LOP ${lopDays}/${totalDays}d, arrears ₹${arrears} -> ₹${ptLiablePay}`,
    );

    // PTEC fixed annual check
    if (emp.category && emp.category.startsWith('PTEC_')) {
      const ptecSlab = rule.slabs.find((s) => s.category === emp.category);
      const annualTax = ptecSlab?.annualFixedTax ?? rule.annualCap;
      trace.push(`3-7. Enrolled person (${emp.category}): Fixed annual tax ₹${annualTax}`);
      return {
        employeeId: emp.employeeId,
        empCode: emp.empCode,
        name: emp.name,
        grossMonthlyPay,
        ptLiablePay,
        computedPt: annualTax,
        ruleVersionId: rule.id,
        trace,
      };
    }

    // Step 3: Exemption check
    if (emp.exemptionCode && emp.exemptionCode !== 'NONE') {
      const exRule = rule.exemptions.find((e) => e.code === emp.exemptionCode);
      if (exRule) {
        trace.push(
          `3. Exempt (${exRule.labelEn}; doc: ${emp.exemptionDocRef ?? 'Verified'}) -> PT = ₹0`,
        );
        return {
          employeeId: emp.employeeId,
          empCode: emp.empCode,
          name: emp.name,
          grossMonthlyPay,
          ptLiablePay,
          computedPt: 0,
          ruleVersionId: rule.id,
          trace,
        };
      }
    }
    trace.push('3. Exemption check: None applicable');

    // Step 6 (checked alongside eligibility): Part-month joiner/leaver days in period
    const workedDays = this.computeWorkedDaysInPeriod(period, totalDays, lopDays, emp.joiningDate, emp.leavingDate);
    if (workedDays < rule.partMonthMinDays) {
      trace.push(
        `6. Part-month rule: worked ${workedDays} days (< minimum ${rule.partMonthMinDays} days) -> PT = ₹0`,
      );
      return {
        employeeId: emp.employeeId,
        empCode: emp.empCode,
        name: emp.name,
        grossMonthlyPay,
        ptLiablePay,
        computedPt: 0,
        ruleVersionId: rule.id,
        trace,
      };
    }

    // Step 4: Match slab by pay and gender
    const category = emp.category ?? 'PTRC_SALARIED';
    const matchingSlab =
      rule.slabs.find(
        (s) =>
          s.category === category &&
          (s.gender === emp.gender || s.gender === 'ALL') &&
          ptLiablePay >= s.lowerLimit &&
          ptLiablePay <= s.upperLimit,
      ) ??
      rule.slabs.find(
        (s) =>
          s.category === category &&
          s.gender === 'ALL' &&
          ptLiablePay >= s.lowerLimit &&
          ptLiablePay <= s.upperLimit,
      );

    let monthlyTax = matchingSlab ? matchingSlab.monthlyTax : 0;
    trace.push(
      `4. Slab matched: ₹${matchingSlab?.lowerLimit ?? 0}-₹${matchingSlab?.upperLimit ?? 0} -> ₹${monthlyTax}`,
    );

    // Step 5: Special-month override & Annual cap enforcement
    if (matchingSlab?.specialMonth === monthNum && matchingSlab.specialMonthTax !== undefined) {
      monthlyTax = matchingSlab.specialMonthTax;
      trace.push(`5. Special-month (${monthNum}) override applied -> ₹${monthlyTax}`);
    }
    const ytdPaid = emp.ytdTaxPaid ?? 0;
    if (ytdPaid + monthlyTax > rule.annualCap) {
      const capped = Math.max(0, rule.annualCap - ytdPaid);
      trace.push(
        `5. Annual cap ₹${rule.annualCap} applied (YTD ₹${ytdPaid}) -> capped to ₹${capped}`,
      );
      monthlyTax = capped;
    } else {
      trace.push(`5. Annual cap check passed (YTD ₹${ytdPaid} + ₹${monthlyTax} <= ₹${rule.annualCap})`);
    }

    // Step 6 & 7: Rounding
    const finalTax = this.roundAmount(monthlyTax, rule.roundingMode);
    trace.push(`6-7. Worked ${workedDays}d (>=${rule.partMonthMinDays}d); rounded PT = ₹${finalTax}`);

    return {
      employeeId: emp.employeeId,
      empCode: emp.empCode,
      name: emp.name,
      grossMonthlyPay,
      ptLiablePay,
      computedPt: finalTax,
      ruleVersionId: rule.id,
      trace,
    };
  }

  private computeWorkedDaysInPeriod(
    period: string,
    totalDays: number,
    lopDays: number,
    joiningDate?: string,
    leavingDate?: string,
  ): number {
    const [yStr, mStr] = period.split('-');
    const year = Number(yStr) || 2026;
    const month = Number(mStr) || 12;
    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const monthEnd = new Date(Date.UTC(year, month - 1, totalDays));

    let startDay = 1;
    let endDay = totalDays;

    if (joiningDate) {
      const jd = new Date(`${joiningDate}T00:00:00Z`);
      if (jd > monthEnd) return 0;
      if (jd >= monthStart && jd <= monthEnd) {
        startDay = jd.getUTCDate();
      }
    }

    if (leavingDate) {
      const ld = new Date(`${leavingDate}T00:00:00Z`);
      if (ld < monthStart) return 0;
      if (ld >= monthStart && ld <= monthEnd) {
        endDay = ld.getUTCDate();
      }
    }

    const activeDays = Math.max(0, endDay - startDay + 1);
    return Math.max(0, activeDays - lopDays);
  }

  calculateUnitReturn(req: UnitCalcRequest): UnitCalcResult {
    const rule = this.selectRuleVersion(req.period, req.ruleVersionId);
    const employeeResults = req.employees.map((e) => this.calculateEmployee(e, req.period, rule));
    const grossPtTax = employeeResults.reduce((acc, r) => acc + r.computedPt, 0);
    const exemptCount = req.employees.filter((e) => e.exemptionCode && e.exemptionCode !== 'NONE').length;

    const creditBf = Math.max(0, req.creditBroughtForward ?? 0);
    const creditUsed = Math.min(grossPtTax, creditBf);
    const creditRemaining = Math.max(0, creditBf - creditUsed);
    const taxAfterCredit = Math.max(0, grossPtTax - creditUsed);

    // Step 9: Late fee and interest from rule table
    let lateFee = 0;
    let interest = 0;
    if (req.filingDate && taxAfterCredit >= 0) {
      const { lateMonths, lateDays } = this.computeLateness(req.period, req.filingDate, rule);
      if (lateDays > 0) {
        const lf = rule.lateFeeInterest;
        if (lf.lateFeeBasis === 'PER_MONTH') {
          lateFee = Math.min(lf.lateFeeMax, Math.max(lf.lateFeeMin, lateMonths * lf.lateFeeRate));
        } else if (lf.lateFeeBasis === 'PER_DAY') {
          lateFee = Math.min(lf.lateFeeMax, Math.max(lf.lateFeeMin, lateDays * lf.lateFeeRate));
        } else {
          lateFee = lf.lateFeeRate;
        }
        interest = this.roundAmount(
          taxAfterCredit * (lf.interestRatePercentPerMonth / 100) * Math.max(1, lateMonths),
          rule.roundingMode,
        );
      }
    }

    const netPayable = taxAfterCredit + lateFee + interest;
    const formulaSummary = `PT_unit = ₹${grossPtTax} - ₹${creditUsed} (Credit b/f) + ₹${lateFee} (Late Fee) + ₹${interest} (Interest) = ₹${netPayable}`;

    return {
      period: req.period,
      ruleVersionId: rule.id,
      ruleVersionLabel: rule.version,
      employeeCount: employeeResults.length,
      exemptCount,
      grossPtTax,
      creditBroughtForward: creditBf,
      creditUsed,
      creditRemaining,
      lateFee,
      interest,
      netPayable,
      formulaSummary,
      employees: employeeResults,
    };
  }

  private computeLateness(
    period: string,
    filingDate: string,
    rule: RuleVersion,
  ): { lateMonths: number; lateDays: number } {
    const monthlyDue = rule.dueDates.find((d) => d.returnType === 'MONTHLY') ?? {
      returnType: 'MONTHLY',
      dueDayOfMonth: 15,
      graceDays: 0,
    };
    const [yStr, mStr] = period.split('-');
    const year = Number(yStr) || 2026;
    const month = Number(mStr) || 12;
    // Monthly return for month M is due on dueDayOfMonth of month M+1
    const dueDate = new Date(Date.UTC(year, month, monthlyDue.dueDayOfMonth + monthlyDue.graceDays));
    const filed = new Date(`${filingDate}T00:00:00Z`);
    const diffMs = filed.getTime() - dueDate.getTime();
    if (diffMs <= 0) {
      return { lateMonths: 0, lateDays: 0 };
    }
    const lateDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    const lateMonths = Math.max(1, Math.ceil(lateDays / 30));
    return { lateMonths, lateDays };
  }

  runVerificationTestPack(ruleVersionId?: string): {
    ruleVersionId: string;
    total: number;
    passedCount: number;
    allPassed: boolean;
    cases: TestPackCaseResult[];
  } {
    const rule = this.selectRuleVersion('2026-10', ruleVersionId);

    // TC-01: Exact SOW Worked Example (Page 7-8)
    const tc1 = this.calculateUnitReturn({
      period: '2026-10',
      ruleVersionId: rule.id,
      employees: [
        { name: 'Employee A', gender: 'MALE', payHeads: { basic: 10000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee B', gender: 'FEMALE', payHeads: { basic: 12000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee C', gender: 'MALE', payHeads: { basic: 15000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee D', gender: 'FEMALE', payHeads: { basic: 25000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'Employee E', gender: 'MALE', payHeads: { basic: 60000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
      ],
    });

    // TC-02: LOP days crossing slab boundary
    const tc2 = this.calculateEmployee(
      {
        name: 'LOP Boundary Case',
        gender: 'MALE',
        payHeads: { basic: 15000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
        lopDays: 10,
        totalDaysInMonth: 30,
      },
      '2026-10',
      rule,
    );

    // TC-03: Arrears pushing across slab
    const tc3 = this.calculateEmployee(
      {
        name: 'Arrears Revision Case',
        gender: 'FEMALE',
        payHeads: { basic: 11000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
        arrears: 2500,
      },
      '2026-10',
      rule,
    );

    // TC-04: Mid-month joiner (<15 days)
    const tc4 = this.calculateEmployee(
      {
        name: 'Late Month Joiner',
        gender: 'MALE',
        joiningDate: '2026-10-22',
        payHeads: { basic: 30000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
      },
      '2026-10',
      rule,
    );

    // TC-05: Annual cap enforcement (YTD Rs 2,400, Cap Rs 2,500)
    const tc5 = this.calculateEmployee(
      {
        name: 'Annual Cap Enforcement',
        gender: 'MALE',
        payHeads: { basic: 30000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
        ytdTaxPaid: 2400,
      },
      '2026-03',
      rule,
    );

    // TC-06: Exemption category (Senior Citizen)
    const tc6 = this.calculateEmployee(
      {
        name: 'Senior Citizen Exempt',
        gender: 'MALE',
        payHeads: { basic: 40000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
        exemptionCode: 'SENIOR_65',
        exemptionDocRef: 'AADHAAR-1959',
      },
      '2026-10',
      rule,
    );

    // TC-07: Credit b/f + Late fee & Interest
    const tc7 = this.calculateUnitReturn({
      period: '2026-10',
      ruleVersionId: rule.id,
      creditBroughtForward: 200,
      filingDate: '2026-11-25',
      employees: [
        { name: 'C1', gender: 'MALE', payHeads: { basic: 20000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'C2', gender: 'MALE', payHeads: { basic: 20000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
        { name: 'C3', gender: 'MALE', payHeads: { basic: 20000, da: 0, hra: 0, bonus: 0, otherAllowance: 0 } },
      ],
    });

    // TC-08: PTEC Fixed Annual Tax
    const tc8 = this.calculateEmployee(
      {
        name: 'Self-Employed PTEC',
        gender: 'MALE',
        category: 'PTEC_SELF_EMPLOYED',
        payHeads: { basic: 0, da: 0, hra: 0, bonus: 0, otherAllowance: 0 },
      },
      '2026-10',
      rule,
    );

    const expectedTc1 = rule.id === 'RULE-2025-V1' ? 600 : 400;

    const cases: TestPackCaseResult[] = [
      {
        id: 'TC-01',
        name: 'SOW Worked Example (Employees A-E)',
        description: 'A(10k), B(12k), C(15k), D(25k), E(60k) summed at unit level',
        expectedAmount: expectedTc1,
        actualAmount: tc1.netPayable,
        passed: tc1.netPayable === expectedTc1,
        trace: [tc1.formulaSummary],
      },
      {
        id: 'TC-02',
        name: 'Loss-of-Pay Days Crossing Slab',
        description: '₹15,000 pay with 10 LOP days (30-day month) -> ₹10,000 liable pay',
        expectedAmount: 0,
        actualAmount: tc2.computedPt,
        passed: tc2.computedPt === 0,
        trace: tc2.trace,
      },
      {
        id: 'TC-03',
        name: 'Salary Revision Arrears Crossing Slab',
        description: '₹11,000 base + ₹2,500 arrears = ₹13,500 liable pay',
        expectedAmount: rule.id === 'RULE-2025-V1' ? 200 : 0,
        actualAmount: tc3.computedPt,
        passed: tc3.computedPt === (rule.id === 'RULE-2025-V1' ? 200 : 0),
        trace: tc3.trace,
      },
      {
        id: 'TC-04',
        name: 'Mid-Month Joiner (<15 Working Days)',
        description: 'Joined 22 Oct (10 days < 15 min days) -> nil PT',
        expectedAmount: 0,
        actualAmount: tc4.computedPt,
        passed: tc4.computedPt === 0,
        trace: tc4.trace,
      },
      {
        id: 'TC-05',
        name: 'Annual Cap Enforcement (₹2,500/yr)',
        description: 'YTD tax ₹2,400 + ₹200 slab -> clamped to ₹100',
        expectedAmount: 100,
        actualAmount: tc5.computedPt,
        passed: tc5.computedPt === 100,
        trace: tc5.trace,
      },
      {
        id: 'TC-06',
        name: 'Statutory Exemption Category',
        description: 'Senior Citizen (65+) with document reference -> ₹0',
        expectedAmount: 0,
        actualAmount: tc6.computedPt,
        passed: tc6.computedPt === 0,
        trace: tc6.trace,
      },
      {
        id: 'TC-07',
        name: 'Credit Brought Forward + Late Fee & Interest',
        description: '₹600 tax - ₹200 credit = ₹400 + ₹200 late fee + ₹6 interest = ₹606',
        expectedAmount: rule.id === 'RULE-2025-V1' ? 606 : 656,
        actualAmount: tc7.netPayable,
        passed: tc7.netPayable === (rule.id === 'RULE-2025-V1' ? 606 : 656),
        trace: [tc7.formulaSummary],
      },
      {
        id: 'TC-08',
        name: 'PTEC Fixed Annual Tax',
        description: 'Enrolled self-employed person fixed annual levy',
        expectedAmount: 2500,
        actualAmount: tc8.computedPt,
        passed: tc8.computedPt === 2500,
        trace: tc8.trace,
      },
    ];

    const passedCount = cases.filter((c) => c.passed).length;
    return {
      ruleVersionId: rule.id,
      total: cases.length,
      passedCount,
      allPassed: passedCount === cases.length,
      cases,
    };
  }
}
