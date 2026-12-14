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
    const name = read(columns.name);
    const rowNumber = index + 1;
    if (['total', 'grand total'].includes(name.toLowerCase())) continue;
    if (!name) {
      errors.push({ rowNumber, message: 'Employee name is required.' });
      continue;
    }

    const designation = read(columns.designation);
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
      payableDays =
        columns.payableDays >= 0
          ? parsePayableDays(read(columns.payableDays), rowNumber)
          : undefined;
      wages =
        columns.wages >= 0
          ? parseMoney(read(columns.wages), 'wages', rowNumber)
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
