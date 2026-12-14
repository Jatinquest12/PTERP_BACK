import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  extractPtStatementMetadata,
  parsePtStatementCsv,
} from './pt-statement-import.js';
import { convertXlsxBufferToCsvText } from './xlsx-reader.js';

describe('parsePtStatementCsv', () => {
  it('sums the PT column and preserves quoted commas in employee names', () => {
    const parsed = parsePtStatementCsv(
      [
        'Sr. No.,Name,Designation,Payable days,Wages,PT',
        '1,"Yadav, Employee",OPERATOR,20,"21,538",200',
        '2,Second Employee,HELPER,10,8846,0',
      ].join('\r\n'),
    );

    expect(parsed).toEqual({
      employees: [
        {
          serialNo: '1',
          name: 'Yadav, Employee',
          designation: 'OPERATOR',
          payableDays: 20,
          wages: 21538,
          pt: 200,
        },
        {
          serialNo: '2',
          name: 'Second Employee',
          designation: 'HELPER',
          payableDays: 10,
          wages: 8846,
          pt: 0,
        },
      ],
      employeeCount: 2,
      errors: [],
      totalWages: 30384,
      totalPt: 200,
    });
  });

  it('accepts a UTF-8 BOM and currency symbols in money columns', () => {
    const parsed = parsePtStatementCsv(
      '\uFEFFSr. No.,Name,Designation,Payable days,Wages,PT\n1,Employee,OPERATOR,30,"₹ 21,538","₹ 200"',
    );

    expect(parsed.totalPt).toBe(200);
  });

  it('extracts names and PT Amount when optional employee columns are absent', () => {
    const parsed = parsePtStatementCsv(
      'Employee Name,Professional Tax Amount\n"Yadav, Employee",₹ 200\nSecond Employee,0',
    );

    expect(parsed).toEqual({
      employees: [
        {
          serialNo: '1',
          name: 'Yadav, Employee',
          pt: 200,
        },
        {
          serialNo: '2',
          name: 'Second Employee',
          pt: 0,
        },
      ],
      employeeCount: 2,
      errors: [],
      totalPt: 200,
    });
    expect(
      parsePtStatementCsv('Name,PT Amount\nEmployee,100').totalPt,
    ).toBe(100);
  });

  it('returns row-level validation errors for malformed employee rows', () => {
    const parsed = parsePtStatementCsv(
      'Sr. No.,Name,Designation,Payable days,Wages,PT\n1,Employee,OPERATOR,20,not-a-number,200\n2,,HELPER,20,100,10',
    );

    expect(parsed.employees).toEqual([]);
    expect(parsed.errors).toEqual([
      { rowNumber: 2, message: 'wages must be a non-negative amount with at most two decimal places.' },
      { rowNumber: 3, message: 'Employee name is required.' },
    ]);

    expect(() =>
      parsePtStatementCsv('Name,Wages,Other\nEmployee,12000,200'),
    ).toThrow('CSV headers must include an employee name column');
  });

  it('parses the Yadav Construction sample CSV with title lines and trailing total', () => {
    const csv = readFileSync(
      resolve(process.cwd(), '..', 'docs', 'samples', 'yadav.csv'),
      'utf-8',
    );
    const meta = extractPtStatementMetadata(csv);
    const parsed = parsePtStatementCsv(csv);

    expect(meta).toEqual({
      unitName: 'YADAV CONSTRUCTION',
      projectName: 'RIL Z2 PROJECT , KUTCHH',
      period: '2026-09',
    });
    expect(parsed.employeeCount).toBe(40);
    expect(parsed.totalPt).toBe(4400);
    expect(parsed.errors).toEqual([]);
  });

  it('tolerates blank optional payable days or wages cells when Name and PT are valid', () => {
    const parsed = parsePtStatementCsv(
      'Sr. No.,Name,Designation,Payable days,Wages,PT\n1,Employee One,HELPER,,,200\n2,Employee Two,HELPER,10,,0',
    );
    expect(parsed.employeeCount).toBe(2);
    expect(parsed.totalPt).toBe(200);
    expect(parsed.errors).toEqual([]);
  });

  it('extracts Name and PT from an .xlsx workbook buffer', () => {
    const entries = [
      {
        name: 'xl/sharedStrings.xml',
        content:
          '<sst><si><t>Sr. No.</t></si><si><t>Name</t></si><si><t>PT</t></si><si><t>Pavan Yadav</t></si><si><t>Amit Yadav</t></si></sst>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2" t="s"><v>3</v></c><c r="C2"><v>200</v></c></row><row r="3"><c r="A3"><v>2</v></c><c r="B3" t="s"><v>4</v></c><c r="C3"><v>0</v></c></row></sheetData></worksheet>',
      },
    ];
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const rawBuf = Buffer.from(entry.content, 'utf8');
      const compBuf = deflateRawSync(rawBuf);
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(compBuf.length, 18);
      local.writeUInt32LE(rawBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);
      localParts.push(local, compBuf);

      const central = Buffer.alloc(46 + nameBuf.length);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(8, 10);
      central.writeUInt32LE(compBuf.length, 20);
      central.writeUInt32LE(rawBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(offset, 42);
      nameBuf.copy(central, 46);
      centralParts.push(central);
      offset += local.length + compBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    const xlsxBuf = Buffer.concat([...localParts, cdBuf, eocd]);

    const csvText = convertXlsxBufferToCsvText(xlsxBuf);
    const parsed = parsePtStatementCsv(csvText);
    expect(parsed.employeeCount).toBe(2);
    expect(parsed.totalPt).toBe(200);
    expect(parsed.employees.map((e) => ({ name: e.name, pt: e.pt }))).toEqual([
      { name: 'Pavan Yadav', pt: 200 },
      { name: 'Amit Yadav', pt: 0 },
    ]);
  });
});
