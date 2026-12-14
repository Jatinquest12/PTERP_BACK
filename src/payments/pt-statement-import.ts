import { BadRequestException } from '@nestjs/common';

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

function parseCsv(text: string): string[][] {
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
    'professionaltax',
    'professionaltaxamount',
    'professionaltaxpt',
    'professionaltaxdeducted',
    'professiontax',
    'professiontaxamount',
    'proftax',
    'proftaxamount',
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

export function extractPtStatementMetadata(csvText: string): {
  unitName?: string;
  projectName?: string;
  period?: string;
} {
  const rows = parseCsv(csvText.replace(/^\uFEFF/, ''));
  const headerRowIndex = rows.findIndex((row) => {
    const headers = row.map(normalizeHeader);
    return headers.some(isNameHeader) && headers.some(isPtHeader);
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
  const rows = parseCsv(csvText.replace(/^\uFEFF/, ''));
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
    return (
      headers.some(isNameHeader) && headers.some(isPtHeader)
    );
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
    designation: column(['designation']),
    payableDays: column(['payabledays', 'dayspayable']),
    wages: column(['wages', 'grosswages']),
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
      const nonEmptyCells = row.map((cell) => cell.trim()).filter(Boolean);
      const ptCandidate = parseOptionalSummaryAmount(read(columns.pt));
      const singleCellSummary =
        nonEmptyCells.length === 1
          ? parseOptionalSummaryAmount(nonEmptyCells[0])
          : null;
      if (
        isTrailingRow &&
        employees.length > 0 &&
        !serialNoRaw &&
        !designation &&
        !read(columns.payableDays) &&
        !read(columns.wages) &&
        ((ptCandidate !== null &&
          Math.round(ptCandidate * 100) === totalPtPaise) ||
          (singleCellSummary !== null &&
            Math.round(singleCellSummary * 100) === totalPtPaise))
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
