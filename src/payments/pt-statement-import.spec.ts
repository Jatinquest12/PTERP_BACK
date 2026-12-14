import { describe, expect, it } from 'vitest';
import { parsePtStatementCsv } from './pt-statement-import.js';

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
});
