import {
  createCipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env');
const { DATABASE_URL, PTERP_PAN_ENCRYPTION_KEY } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required.');
if (!PTERP_PAN_ENCRYPTION_KEY) {
  throw new Error(
    'PTERP_PAN_ENCRYPTION_KEY is required to migrate employee PANs.',
  );
}

const key = Buffer.from(PTERP_PAN_ENCRYPTION_KEY, 'base64');
if (key.length !== 32) {
  throw new Error(
    'PTERP_PAN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
  );
}

const stableUuid = (value) => {
  const bytes = createHash('sha256')
    .update(`pterp-employee-v1:${value}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

function encryptPan(pan) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(pan.trim().toUpperCase(), 'utf8'),
    cipher.final(),
  ]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

function fingerprintPan(pan) {
  return createHmac('sha256', key)
    .update(pan.trim().toUpperCase())
    .digest('hex');
}

function requiredNumber(value, label) {
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) {
    throw new Error(
      `Employee migration contains invalid ${label}; no data was committed.`,
    );
  }
  return result;
}

const sourcePath = resolve(process.cwd(), 'data', 'pterp-db.json');
const legacy = JSON.parse(await readFile(sourcePath, 'utf8'));
const client = new pg.Client({ connectionString: DATABASE_URL });
let employeesInserted = 0;
let historiesInserted = 0;
let monthlyPaysInserted = 0;

try {
  await client.connect();
  await client.query('BEGIN');

  for (const employee of legacy.employees ?? []) {
    const pan =
      typeof employee.pan === 'string' ? employee.pan.trim().toUpperCase() : '';
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new Error(
        `Employee ${employee.id ?? '(unknown)'} has an invalid PAN; no data was committed.`,
      );
    }
    const payHeads = employee.payHeads ?? {};
    const result = await client.query(
      `INSERT INTO employee_records
         (id, unit_id, emp_code, name, gender, pan_encrypted, pan_fingerprint,
          joining_date, leaving_date, basic_pay, da_pay, hra_pay, bonus_pay,
          other_allowance_pay, exemption_category, exemption_doc_ref, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (id) DO NOTHING`,
      [
        employee.id,
        employee.unitId,
        employee.empCode,
        employee.name,
        employee.gender,
        encryptPan(pan),
        fingerprintPan(pan),
        employee.joiningDate,
        employee.leavingDate ?? null,
        requiredNumber(payHeads.basic, 'basic pay'),
        requiredNumber(payHeads.da, 'DA pay'),
        requiredNumber(payHeads.hra, 'HRA pay'),
        requiredNumber(payHeads.bonus, 'bonus pay'),
        requiredNumber(payHeads.otherAllowance, 'other allowance pay'),
        employee.exemptionCategory ?? 'NONE',
        employee.exemptionDocRef ?? null,
        employee.status,
      ],
    );
    employeesInserted += result.rowCount ?? 0;

    for (const [index, item] of (employee.history ?? []).entries()) {
      const historyId = stableUuid(
        `${employee.id}:${index}:${item.at}:${item.by}:${item.summary}`,
      );
      const historyResult = await client.query(
        `INSERT INTO employee_history (id, employee_id, occurred_at, changed_by, summary)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO NOTHING`,
        [historyId, employee.id, new Date(item.at), item.by, item.summary],
      );
      historiesInserted += historyResult.rowCount ?? 0;
    }
  }

  for (const pay of legacy.monthlyPays ?? []) {
    const result = await client.query(
      `INSERT INTO monthly_pays
         (id, unit_id, period, employee_id, gross_pay, pt_liable_pay, arrears,
          lop_days, total_days_in_month, exemption_code, exemption_doc_ref,
          computed_pt, rule_version_used, calculation_trace)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO NOTHING`,
      [
        pay.id,
        pay.unitId,
        pay.period,
        pay.employeeId,
        requiredNumber(pay.grossPay, 'gross pay'),
        requiredNumber(pay.ptLiablePay, 'PT-liable pay'),
        requiredNumber(pay.arrears, 'arrears'),
        requiredNumber(pay.lopDays, 'LOP days'),
        requiredNumber(pay.totalDaysInMonth, 'days in month'),
        pay.exemptionCode ?? 'NONE',
        pay.exemptionDocRef ?? null,
        requiredNumber(pay.computedPt, 'computed PT'),
        pay.ruleVersionUsed,
        pay.calculationTrace ?? [],
      ],
    );
    monthlyPaysInserted += result.rowCount ?? 0;
  }

  await client.query('COMMIT');
  console.log(
    `Employee/payroll backfill complete. Inserted ${employeesInserted} employees, ${historiesInserted} history entries, ${monthlyPaysInserted} monthly pay records.`,
  );
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
