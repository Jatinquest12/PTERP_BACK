import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  extractPtStatementMetadata,
  getPtPayrollTemplateCsv,
  getPtPayrollTemplateXlsx,
  parseHrPayrollPtSheet,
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

  it('extracts both real PTax Sep and PTax july2026 payroll sheet formats cleanly', () => {
    const ptaxSepCsv = [
      'YADAV CONSTRUCTION',
      'RIL Z2 PROJECT , KUTCHH',
      'PROFESSIONAL TAX PAYABLE FOR THE MONTH OF SEPTEMBER 2026',
      'Sr. No.,Name,Designation,Total Days,Leaves,Payable days,Net Salary,Payble Salary,Payable Gross,Payble Basic,Payble HRA,Payble CONV,Payble PF(12%),Payble ESIC(0.75),PT,Actual Deduction,Actual Basic,Actual HRA,Actual CONV,Actual Gross',
      '1,Pavan Balkaran Yadav,OPERATOR,30,1,29,18725,17901,19333,9667,6767,2900,1160,73,200,1433,10000,7000,3000,20000',
      '2,Kadir Bhoja Kathat,TRELOR DRIVER,30,4,26,18725,16028,17333,8667,6067,2600,1040,65,200,1305,10000,7000,3000,20000',
      ',,,,,55,37450,33929,,,,,,,400,,,,,',
    ].join('\n');

    const sepPt = parsePtStatementCsv(ptaxSepCsv);
    expect(sepPt.employeeCount).toBe(2);
    expect(sepPt.totalPt).toBe(400);
    expect(sepPt.errors).toEqual([]);

    const sepHr = parseHrPayrollPtSheet(ptaxSepCsv);
    expect(sepHr.metadata.period).toBe('2026-09');
    expect(sepHr.totalExtractedPt).toBe(400);
    expect(sepHr.rows[0]).toMatchObject({
      name: 'Pavan Balkaran Yadav',
      designation: 'OPERATOR',
      basicPay: 10000,
      hraPay: 7000,
      otherAllowancePay: 3000,
      lopDays: 1,
      extractedPt: 200,
    });

    const ptaxJulyCsv = [
      'SHLOKA INFRA',
      'RIL Z2 PROJECT , KUTCHH',
      'PROFESSIONAL TAX PAYABLE FOR THE MONTH OF JULY 2026',
      'SR NO,Employee Name,Designation,Present,Wages For PF,Wages For ESI,OT Hours,OT Rs,Advance,Professinal Tax,LWF,Remarks,A/c 1,A/c 10,Bank Ac No,Bank Name,PH,CL,EL,OFF,LWP',
      '1,SANTOSH GANESH JADHAV,PROJECT INCHARGE,27,15000,0,0,0,0,200,0,,1800,0,, ,0,0,0,4,0',
      '2,GAUTAMBHAI GOPALBHAI PARMAR,HELPER,12,6667,0,0,0,0,0,0,,800,555,, ,0,0,0,4,15',
      'Grand Total,,,,21667,0,0,0,0,200,0,,2600,555,,,,0,0,8,15',
    ].join('\n');

    const julyPt = parsePtStatementCsv(ptaxJulyCsv);
    expect(julyPt.employeeCount).toBe(2);
    expect(julyPt.totalPt).toBe(200);
    expect(julyPt.errors).toEqual([]);

    const julyHr = parseHrPayrollPtSheet(ptaxJulyCsv);
    expect(julyHr.metadata).toEqual({
      unitName: 'SHLOKA INFRA',
      projectName: 'RIL Z2 PROJECT KUTCHH',
      period: '2026-07',
    });
    expect(julyHr.totalExtractedPt).toBe(200);
    expect(julyHr.rows[0]).toMatchObject({
      name: 'SANTOSH GANESH JADHAV',
      designation: 'PROJECT INCHARGE',
      basicPay: 15000,
      salaryTotal: 15000,
      extractedPt: 200,
    });
    expect(julyHr.rows[1].extractedPt).toBe(0);
  });

  it('builds a valid PTax Excel and CSV template accepted by both Payment and HR parsers', () => {
    const templateCsv = getPtPayrollTemplateCsv('NESTFAB ENGINEERING');
    const xlsxCsv = convertXlsxBufferToCsvText(
      getPtPayrollTemplateXlsx('NESTFAB ENGINEERING'),
    );
    for (const csvText of [templateCsv, xlsxCsv]) {
      const paymentParsed = parsePtStatementCsv(csvText);
      expect(paymentParsed.employeeCount).toBe(2);
      expect(paymentParsed.totalPt).toBe(200);
      expect(paymentParsed.errors).toEqual([]);

      const hrParsed = parseHrPayrollPtSheet(csvText);
      expect(hrParsed.metadata.unitName).toBe('NESTFAB ENGINEERING');
      expect(hrParsed.metadata.period).toBe('2026-09');
      expect(hrParsed.totalExtractedPt).toBe(200);
      expect(hrParsed.rows).toHaveLength(2);
    }
  });
});
