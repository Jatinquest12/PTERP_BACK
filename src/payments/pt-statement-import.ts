import { BadRequestException } from '@nestjs/common';

export interface PtStatementLine {
  serialNo: string;
  name: string;
  designation: string;
  payableDays: number;
  wages: number;
  pt: number;
}

export interface ParsedPtStatement {
  employees: PtStatementLine[];
  employeeCount: number;
  totalWages: number;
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
      headers.some((header) => ['name', 'employeename'].includes(header)) &&
      headers.some((header) => ['wages', 'grosswages'].includes(header)) &&
      headers.some((header) =>
        ['pt', 'professionaltax', 'professionaltaxamount'].includes(header),
      )
    );
  });
  if (headerRowIndex < 0) {
    throw new BadRequestException(
      'CSV headers must include Name, Designation, Payable days, Wages, and PT.',
    );
  }

  const headers = rows[headerRowIndex].map(normalizeHeader);
  const column = (aliases: string[]) =>
    headers.findIndex((header) => aliases.includes(header));
  const columns = {
    serialNo: column(['srno', 'sno', 'serialno', 'serialnumber']),
    name: column(['name', 'employeename']),
    designation: column(['designation']),
    payableDays: column(['payabledays', 'dayspayable']),
    wages: column(['wages', 'grosswages']),
    pt: column(['pt', 'professionaltax', 'professionaltaxamount']),
  };
  const missing = (
    ['name', 'designation', 'payableDays', 'wages', 'pt'] as const
  ).filter((key) => columns[key] < 0);
  if (missing.length > 0) {
    throw new BadRequestException(
      `CSV is missing required columns: ${missing.join(', ')}.`,
    );
  }

  const employees: PtStatementLine[] = [];
  let totalWagesPaise = 0;
  let totalPtPaise = 0;
  for (let index = headerRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    const read = (columnIndex: number) =>
      columnIndex >= 0 ? (row[columnIndex] ?? '').trim() : '';
    const name = read(columns.name);
    if (!name || ['total', 'grand total'].includes(name.toLowerCase())) continue;

    const rowNumber = index + 1;
    const designation = read(columns.designation);
    if (name.length > 160 || designation.length > 120) {
      throw new BadRequestException(
        `CSV row ${rowNumber}: employee name or designation is too long.`,
      );
    }

    const payableDays = parsePayableDays(
      read(columns.payableDays),
      rowNumber,
    );
    const wages = parseMoney(read(columns.wages), 'wages', rowNumber);
    const pt = parseMoney(read(columns.pt), 'PT', rowNumber);
    const wagesPaise = Math.round(wages * 100);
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
      designation,
      payableDays,
      wages,
      pt,
    });
  }

  if (employees.length === 0) {
    throw new BadRequestException('CSV contains no valid employee rows.');
  }

  return {
    employees,
    employeeCount: employees.length,
    totalWages: moneyInRupees(totalWagesPaise),
    totalPt: moneyInRupees(totalPtPaise),
  };
}
