import { BadRequestException } from '@nestjs/common';
import { buildMinimalXlsxRowsBuffer } from './xlsx-reader.js';

export function getPtPayrollTemplateRows(
  unitName = 'YADAV CONSTRUCTION',
): Array<Array<string | number>> {
  return [
    [unitName.toUpperCase()],
    ['RIL Z2 PROJECT , KUTCHH'],
    ['PROFESSIONAL TAX PAYABLE FOR THE MONTH OF SEPTEMBER 2026'],
    [
      'Sr. No.',
      'Name',
      'Designation',
      'Total Days',
      'Leaves',
      'Payable days',
      'Actual Basic',
      'Actual HRA',
      'Actual CONV',
      'Actual Gross',
      'Payble Salary',
      'PT',
    ],
    [1, 'Pavan Balkaran Yadav', 'OPERATOR', 30, 1, 29, 10000, 7000, 3000, 20000, 17901, 200],
    [2, 'GAUTAMBHAI GOPALBHAI PARMAR', 'HELPER', 30, 18, 12, 6000, 0, 0, 6000, 2400, 0],
    ['Grand Total', '', '', '', '', 41, 16000, 7000, 3000, 26000, 20301, 200],
  ];
}

export function getPtPayrollTemplateCsv(unitName?: string): string {
  return getPtPayrollTemplateRows(unitName)
    .map((row) =>
      row
        .map((cell) => {
          const text = String(cell);
          return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        })
        .join(','),
    )
    .join('\n');
}

export function getPtPayrollTemplateXlsx(unitName?: string): Buffer {
  return buildMinimalXlsxRowsBuffer(getPtPayrollTemplateRows(unitName), 'PTax Sep');
}

export interface PtStatementLine {
  serialNo: string;
  name: string;
  designation?: string;
  payableDays?: number;
  wages?: number;
  pt: number;
}

export interface ParsedPtStatement {
  employees: PtStatementLine[];
  errors: Array<{ rowNumber: number; message: string }>;
  employeeCount: number;
  totalWages?: number;
  totalPt: number;
}

export interface HrPayrollPtRow {
  rowNumber: number;
  serialNo: string;
  name: string;
  designation?: string;
  department?: string;
  basicPay: number;
  daPay: number;
  hraPay: number;
  bonusPay: number;
  otherAllowancePay: number;
  salaryTotal: number;
  netPayableSalary: number;
  payableDays?: number;
  pfDeduction?: number;
  esicDeduction?: number;
  bankAccountNo?: string;
  bankName?: string;
  ifscCode?: string;
  lopDays: number;
  extractedPt: number;
}

export interface ParsedHrPayrollPtSheet {
  metadata: {
    unitName?: string;
    projectName?: string;
    period?: string;
  };
  totalRows: number;
  rows: HrPayrollPtRow[];
  errors: Array<{ rowNumber: number; name?: string; message: string }>;
  totalSalary: number;
  totalNetPayableSalary: number;
  totalExtractedPt: number;
}

export function parseCsvMatrix(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ',') {
      row.push(field.trim());
      field = '';
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += character;
    }
  }

  if (quoted) {
    throw new BadRequestException('CSV contains an unclosed quoted field.');
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function normalizeHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function isNameHeader(header: string): boolean {
  return [
    'name',
    'employeename',
    'nameofemployee',
    'nameofworkman',
  ].includes(header);
}

function isPtHeader(header: string): boolean {
  return [
    'pt',
    'ptamount',
    'ptdeducted',
    'ptpayable',
    'ptax',
    'professionaltax',
    'professionaltaxamount',
    'professionaltaxpt',
    'professionaltaxdeducted',
    'professinaltax',
    'professinaltaxamount',
    'professiontax',
    'professiontaxamount',
    'proftax',
    'proftaxamount',
  ].includes(header);
}

function isSalaryColumnHeader(header: string): boolean {
  return [
    'wages',
    'grosswages',
    'wagesforpf',
    'wagesforesi',
    'payblesalary',
    'payablesalary',
    'payablegross',
    'actualgross',
    'actualbasic',
    'payblebasic',
    'payablebasic',
    'netsalary',
    'netamount',
    'totalsalary',
    'salary',
    'basic',
  ].includes(header);
}

function parseMoney(value: string, label: string, rowNumber: number): number {
  const normalized = value.replace(/[₹,\s]/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
    throw new BadRequestException(
      `CSV row ${rowNumber}: ${label} must be a non-negative amount with at most two decimal places.`,
    );
  }
  const amount = Number(normalized);
  if (!Number.isSafeInteger(Math.round(amount * 100))) {
    throw new BadRequestException(`CSV row ${rowNumber}: ${label} is too large.`);
  }
  return amount;
}

function parseOptionalNonNegativeNumber(value: string): number {
  const normalized = value.replace(/[₹,\s]/g, '');
  if (!normalized || !/^\d+(?:\.\d+)?$/.test(normalized)) return 0;
  const num = Number(normalized);
  return Number.isFinite(num) && num >= 0 ? Math.round(num * 100) / 100 : 0;
}

function parsePayableDays(value: string, rowNumber: number): number {
  const days = Number(value);
  if (!value || !Number.isFinite(days) || days < 0 || days > 31) {
    throw new BadRequestException(
      `CSV row ${rowNumber}: payable days must be between 0 and 31.`,
    );
  }
  return days;
}

function moneyInRupees(paise: number): number {
  return paise / 100;
}

function isTotalLabel(value: string): boolean {
  return /^(grand\s+)?total\b/i.test(value.trim());
}

function parseOptionalSummaryAmount(value: string): number | null {
  const normalized = value.replace(/[₹,\s]/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  return Number(normalized);
}

function isTrailingSummaryRow(params: {
  isLastRow: boolean;
  row: string[];
  employeeCount: number;
  serialNoRaw: string;
  designation: string;
  ptRaw: string;
  totalPtPaise: number;
}): boolean {
  if (!params.isLastRow || params.employeeCount === 0) return false;
  const nonEmptyCells = params.row.map((c) => c.trim()).filter(Boolean);
  if (nonEmptyCells.length === 0) return false;
  const singleCellSummary =
    nonEmptyCells.length === 1
      ? parseOptionalSummaryAmount(nonEmptyCells[0])
      : null;
  if (
    singleCellSummary !== null &&
    Math.round(singleCellSummary * 100) === params.totalPtPaise
  ) {
    return true;
  }
  if (params.serialNoRaw || params.designation) return false;
  const allNumeric = nonEmptyCells.every((c) =>
    /^\d+(?:\.\d+)?$/.test(c.replace(/[₹,\s]/g, '')),
  );
  const ptCandidate = parseOptionalSummaryAmount(params.ptRaw);
  return (
    ptCandidate !== null &&
    Math.round(ptCandidate * 100) === params.totalPtPaise &&
    allNumeric
  );
}

export function extractPtStatementMetadata(csvText: string): {
  unitName?: string;
  projectName?: string;
  period?: string;
} {
  const rows = parseCsvMatrix(csvText.replace(/^\uFEFF/, ''));
  const headerRowIndex = rows.findIndex((row) => {
    const headers = row.map(normalizeHeader);
    return (
      headers.some(isNameHeader) &&
      (headers.some(isPtHeader) || headers.some(isSalaryColumnHeader))
    );
  });
  const preambleLines = rows
    .slice(0, headerRowIndex >= 0 ? headerRowIndex : Math.min(rows.length, 5))
    .flatMap((row) => row.join(' ').split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean);

  let unitName: string | undefined;
  let projectName: string | undefined;
  let period: string | undefined;

  const months: Record<string, string> = {
    january: '01',
    february: '02',
    march: '03',
    april: '04',
    may: '05',
    june: '06',
    july: '07',
    august: '08',
    september: '09',
    october: '10',
    november: '11',
    december: '12',
  };

  for (const line of preambleLines) {
    const monthMatch = line.match(
      /\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(20\d{2})\b/i,
    );
    if (monthMatch && !period) {
      const monthNum = months[monthMatch[1].toLowerCase()];
      if (monthNum) period = `${monthMatch[2]}-${monthNum}`;
    } else if (!unitName && !/professional tax/i.test(line)) {
      unitName = line;
    } else if (!projectName && !/professional tax/i.test(line)) {
      projectName = line;
    }
  }

  return {
    ...(unitName ? { unitName } : {}),
    ...(projectName ? { projectName } : {}),
    ...(period ? { period } : {}),
  };
}

export function parsePtStatementCsv(csvText: string): ParsedPtStatement {
  const rows = parseCsvMatrix(csvText.replace(/^\uFEFF/, ''));
  if (rows.length < 2) {
    throw new BadRequestException(
      'CSV must contain a header row and at least one employee row.',
    );
  }
  if (rows.length > 5001) {
    throw new BadRequestException('A PT statement cannot exceed 5,000 employees.');
  }

  const headerRowIndex = rows.findIndex((row) => {
    const headers = row.map(normalizeHeader);
    return headers.some(isNameHeader) && headers.some(isPtHeader);
  });
  if (headerRowIndex < 0) {
    throw new BadRequestException(
      'CSV headers must include an employee name column and a PT or professional tax amount column.',
    );
  }

  const headers = rows[headerRowIndex].map(normalizeHeader);
  const column = (aliases: string[]) =>
    headers.findIndex((header) => aliases.includes(header));
  const columns = {
    serialNo: column(['srno', 'sno', 'serialno', 'serialnumber']),
    name: headers.findIndex(isNameHeader),
    designation: column(['designation', 'role']),
    payableDays: column(['payabledays', 'dayspayable', 'present', 'presentdays']),
    wages: column([
      'wages',
      'grosswages',
      'payblesalary',
      'payablesalary',
      'payablegross',
      'actualgross',
      'wagesforpf',
      'wagesforesi',
      'netsalary',
      'netamount',
      'totalsalary',
      'salary',
    ]),
    pt: headers.findIndex(isPtHeader),
  };

  const employees: PtStatementLine[] = [];
  const errors: ParsedPtStatement['errors'] = [];
  let totalWagesPaise = 0;
  let totalPtPaise = 0;
  for (let index = headerRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    const read = (columnIndex: number) =>
      columnIndex >= 0 ? (row[columnIndex] ?? '').trim() : '';
    const serialNoRaw = read(columns.serialNo);
    const name = read(columns.name);
    const designation = read(columns.designation);
    const rowNumber = index + 1;
    if (
      isTotalLabel(name) ||
      isTotalLabel(serialNoRaw) ||
      isTotalLabel(designation)
    ) {
      continue;
    }

    const isTrailingRow = index === rows.length - 1;
    if (!name) {
      if (
        isTrailingSummaryRow({
          isLastRow: isTrailingRow,
          row,
          employeeCount: employees.length,
          serialNoRaw,
          designation,
          ptRaw: read(columns.pt),
          totalPtPaise,
        })
      ) {
        continue;
      }
      errors.push({ rowNumber, message: 'Employee name is required.' });
      continue;
    }

    if (name.length > 160 || designation.length > 120) {
      errors.push({
        rowNumber,
        message: 'Employee name or designation is too long.',
      });
      continue;
    }

    let payableDays: number | undefined;
    let wages: number | undefined;
    let pt: number;
    try {
      const payableDaysRaw = read(columns.payableDays);
      const wagesRaw = read(columns.wages);
      payableDays =
        columns.payableDays >= 0 && payableDaysRaw !== ''
          ? parsePayableDays(payableDaysRaw, rowNumber)
          : undefined;
      wages =
        columns.wages >= 0 && wagesRaw !== ''
          ? parseMoney(wagesRaw, 'wages', rowNumber)
          : undefined;
      pt = parseMoney(read(columns.pt), 'PT', rowNumber);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      errors.push({
        rowNumber,
        message: error.message.replace(/^CSV row \d+: /, ''),
      });
      continue;
    }
    const wagesPaise = Math.round((wages ?? 0) * 100);
    const ptPaise = Math.round(pt * 100);
    totalWagesPaise += wagesPaise;
    totalPtPaise += ptPaise;
    if (
      !Number.isSafeInteger(totalWagesPaise) ||
      !Number.isSafeInteger(totalPtPaise)
    ) {
      throw new BadRequestException('CSV totals exceed the supported amount.');
    }

    employees.push({
      serialNo: read(columns.serialNo) || String(employees.length + 1),
      name,
      ...(designation ? { designation } : {}),
      ...(payableDays !== undefined ? { payableDays } : {}),
      ...(wages !== undefined ? { wages } : {}),
      pt,
    });
  }

  if (employees.length === 0 && errors.length === 0) {
    throw new BadRequestException('CSV contains no valid employee rows.');
  }

  return {
    employees,
    errors,
    employeeCount: employees.length,
    ...(columns.wages >= 0
      ? { totalWages: moneyInRupees(totalWagesPaise) }
      : {}),
    totalPt: moneyInRupees(totalPtPaise),
  };
}

export function looksLikeHrPayrollPtSheet(csvText: string): boolean {
  const rows = parseCsvMatrix(csvText.replace(/^\uFEFF/, ''));
  return rows.slice(0, 20).some((row) => {
    const headers = row.map(normalizeHeader);
    const hasEmpCodeOrPan =
      headers.includes('empcode') ||
      headers.includes('employeecode') ||
      headers.includes('pan') ||
      headers.includes('panno') ||
      headers.includes('pannumber');
    if (hasEmpCodeOrPan) return false;
    return (
      headers.some(isNameHeader) &&
      (headers.some(isPtHeader) || headers.some(isSalaryColumnHeader))
    );
  });
}

export function parseHrPayrollPtSheet(csvText: string): ParsedHrPayrollPtSheet {
  const rows = parseCsvMatrix(csvText.replace(/^\uFEFF/, ''));
  const metadata = extractPtStatementMetadata(csvText);
  const headerRowIndex = rows.findIndex((row) => {
    const headers = row.map(normalizeHeader);
    return (
      headers.some(isNameHeader) &&
      (headers.some(isPtHeader) || headers.some(isSalaryColumnHeader))
    );
  });
  if (headerRowIndex < 0) {
    throw new BadRequestException(
      'Uploaded sheet must contain Name / Employee Name and Salary or PT columns.',
    );
  }

  const headers = rows[headerRowIndex].map(normalizeHeader);
  const column = (aliases: string[]) =>
    headers.findIndex((h) => aliases.includes(h));

  const idx = {
    serialNo: column(['srno', 'sno', 'serialno', 'serialnumber']),
    name: headers.findIndex(isNameHeader),
    designation: column(['designation', 'role']),
    department: column(['department', 'dept']),
    actualBasic: column(['actualbasic', 'basic', 'basicpay', 'basicsalary']),
    payableBasic: column(['payblebasic', 'payablebasic']),
    actualHra: column(['actualhra', 'hra', 'hrapay']),
    payableHra: column(['payblehra', 'payablehra']),
    actualConv: column(['actualconv', 'conv', 'conveyance']),
    payableConv: column(['paybleconv', 'payableconv']),
    da: column(['da', 'dapay']),
    bonus: column(['bonus', 'bonuspay']),
    otRs: column(['otrs', 'overtime', 'other', 'otherallowance', 'otherallowancepay']),
    actualGross: column(['actualgross', 'payablegross', 'grosssalary']),
    paybleSalaryExplicit: column(['payblesalary', 'payablesalary']),
    netAmount: column(['netamount', 'netsalary']),
    paybleSalary: column([
      'payblesalary',
      'payablesalary',
      'netsalary',
      'netamount',
      'totalsalary',
      'salary',
      'wages',
      'grosswages',
    ]),
    wagesForPf: column(['wagesforpf']),
    wagesForEsi: column(['wagesforesi']),
    payableDays: column(['payabledays', 'dayspayable', 'present', 'presentdays']),
    pfDeduction: column(['payblepf12', 'payablepf12', 'pf']),
    esicDeduction: column(['paybleesic075', 'payableesic075', 'esic']),
    bankAccountNo: column(['bankacno', 'bankaccountno', 'accountno', 'bankaccount', 'acno']),
    bankName: column(['bankname']),
    ifscCode: column(['ifsc', 'ifsccode']),
    leaves: column(['leaves', 'lwp', 'lop', 'lopdays']),
    pt: headers.findIndex(isPtHeader),
  };

  const parsedRows: HrPayrollPtRow[] = [];
  const errors: ParsedHrPayrollPtSheet['errors'] = [];
  let totalPtPaise = 0;
  let totalSalaryPaise = 0;
  let totalNetPayablePaise = 0;

  for (let i = headerRowIndex + 1; i < rows.length; i += 1) {
    const row = rows[i];
    const read = (colIdx: number) =>
      colIdx >= 0 ? (row[colIdx] ?? '').trim() : '';
    const rowNumber = i + 1;
    const serialNoRaw = read(idx.serialNo);
    const name = read(idx.name).replace(/\s+/g, ' ');
    const designation = read(idx.designation);
    const department = read(idx.department);

    if (
      isTotalLabel(name) ||
      isTotalLabel(serialNoRaw) ||
      isTotalLabel(designation)
    ) {
      continue;
    }

    const isTrailingRow = i === rows.length - 1;
    if (!name) {
      if (
        isTrailingSummaryRow({
          isLastRow: isTrailingRow,
          row,
          employeeCount: parsedRows.length,
          serialNoRaw,
          designation,
          ptRaw: read(idx.pt),
          totalPtPaise,
        })
      ) {
        continue;
      }
      errors.push({ rowNumber, message: 'Employee name is required.' });
      continue;
    }

    let extractedPt = 0;
    if (idx.pt >= 0) {
      const ptRaw = read(idx.pt);
      if (ptRaw !== '') {
        try {
          extractedPt = parseMoney(ptRaw, 'PT', rowNumber);
        } catch (error) {
          errors.push({
            rowNumber,
            name,
            message:
              error instanceof Error
                ? error.message.replace(/^CSV row \d+: /, '')
                : 'Invalid PT amount.',
          });
          continue;
        }
      }
    }

    const basicDirect =
      idx.actualBasic >= 0
        ? parseOptionalNonNegativeNumber(read(idx.actualBasic))
        : idx.payableBasic >= 0
          ? parseOptionalNonNegativeNumber(read(idx.payableBasic))
          : 0;
    const hraPay =
      idx.actualHra >= 0
        ? parseOptionalNonNegativeNumber(read(idx.actualHra))
        : idx.payableHra >= 0
          ? parseOptionalNonNegativeNumber(read(idx.payableHra))
          : 0;
    const daPay = idx.da >= 0 ? parseOptionalNonNegativeNumber(read(idx.da)) : 0;
    const bonusPay =
      idx.bonus >= 0 ? parseOptionalNonNegativeNumber(read(idx.bonus)) : 0;
    const convOrOt =
      idx.actualConv >= 0
        ? parseOptionalNonNegativeNumber(read(idx.actualConv))
        : idx.payableConv >= 0
          ? parseOptionalNonNegativeNumber(read(idx.payableConv))
          : idx.otRs >= 0
            ? parseOptionalNonNegativeNumber(read(idx.otRs))
            : 0;

    // Fallback for sheets like PTax july'2026 where only Wages For PF / Wages For ESI / Payble Salary exists
    const fallbackSalary =
      parseOptionalNonNegativeNumber(read(idx.actualGross)) ||
      parseOptionalNonNegativeNumber(read(idx.paybleSalary)) ||
      parseOptionalNonNegativeNumber(read(idx.wagesForPf)) ||
      parseOptionalNonNegativeNumber(read(idx.wagesForEsi));

    const basicPay =
      basicDirect > 0 || hraPay > 0 || daPay > 0 ? basicDirect : fallbackSalary;
    const otherAllowancePay = convOrOt;
    const salaryTotal =
      basicPay + daPay + hraPay + bonusPay + otherAllowancePay || fallbackSalary;
    const netPayableSalary =
      parseOptionalNonNegativeNumber(read(idx.paybleSalaryExplicit)) ||
      parseOptionalNonNegativeNumber(read(idx.netAmount)) ||
      fallbackSalary ||
      salaryTotal;
    const payableDays =
      idx.payableDays >= 0 && read(idx.payableDays) !== ''
        ? parseOptionalNonNegativeNumber(read(idx.payableDays))
        : undefined;
    const pfDeduction =
      idx.pfDeduction >= 0 && read(idx.pfDeduction) !== ''
        ? parseOptionalNonNegativeNumber(read(idx.pfDeduction))
        : undefined;
    const esicDeduction =
      idx.esicDeduction >= 0 && read(idx.esicDeduction) !== ''
        ? parseOptionalNonNegativeNumber(read(idx.esicDeduction))
        : undefined;
    const rawBankAcct = read(idx.bankAccountNo)
      .replace(/^'+\s*/, '')
      .trim();
    const bankAccountNo =
      rawBankAcct && rawBankAcct !== '0' && rawBankAcct !== '-'
        ? rawBankAcct
        : undefined;
    const rawBankName = read(idx.bankName).replace(/\s+/g, ' ').trim();
    const bankName =
      rawBankName && rawBankName !== '0' && rawBankName !== '-'
        ? rawBankName
        : undefined;
    const rawIfsc = read(idx.ifscCode).trim().toUpperCase();
    const ifscCode = rawIfsc && rawIfsc !== '0' ? rawIfsc : undefined;
    const lopDays =
      idx.leaves >= 0 ? parseOptionalNonNegativeNumber(read(idx.leaves)) : 0;

    totalPtPaise += Math.round(extractedPt * 100);
    totalSalaryPaise += Math.round(salaryTotal * 100);
    totalNetPayablePaise += Math.round(netPayableSalary * 100);

    parsedRows.push({
      rowNumber,
      serialNo: serialNoRaw || String(parsedRows.length + 1),
      name,
      ...(designation ? { designation } : {}),
      ...(department ? { department } : {}),
      basicPay,
      daPay,
      hraPay,
      bonusPay,
      otherAllowancePay,
      salaryTotal,
      netPayableSalary,
      ...(payableDays !== undefined ? { payableDays } : {}),
      ...(pfDeduction !== undefined ? { pfDeduction } : {}),
      ...(esicDeduction !== undefined ? { esicDeduction } : {}),
      ...(bankAccountNo ? { bankAccountNo } : {}),
      ...(bankName ? { bankName } : {}),
      ...(ifscCode ? { ifscCode } : {}),
      lopDays,
      extractedPt,
    });
  }

  if (parsedRows.length === 0 && errors.length === 0) {
    throw new BadRequestException('Uploaded sheet contains no valid employee rows.');
  }

  return {
    metadata,
    totalRows: parsedRows.length + errors.length,
    rows: parsedRows,
    errors,
    totalSalary: moneyInRupees(totalSalaryPaise),
    totalNetPayableSalary: moneyInRupees(totalNetPayablePaise),
    totalExtractedPt: moneyInRupees(totalPtPaise),
  };
}
