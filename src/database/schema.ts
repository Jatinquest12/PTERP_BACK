import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const stakeholderRoleEnum = pgEnum('stakeholder_role', [
  'UNIT',
  'ASSOCIATE',
  'PT_OFFICER',
  'APPELLATE_AUTHORITY',
  'GIDC_ADMIN_OFFICER',
  'ACCOUNTS_OFFICER',
  'LEADERSHIP_AUDITOR',
  'SYSTEM_ADMIN',
  'HELPDESK',
]);

export const unitSubRoleEnum = pgEnum('unit_sub_role', [
  'SIGNATORY',
  'PAYROLL_HR',
  'ACCOUNTS',
  'UNIT_ADMIN',
  'HR_ADMIN',
  'HR_EXECUTIVE',
  'HR_VIEWER',
  'ACCOUNTS_ADMIN',
  'ACCOUNTS_EXECUTIVE',
  'ACCOUNTS_VIEWER',
]);

export const scopeTypeEnum = pgEnum('scope_type', [
  'GLOBAL',
  'UNIT',
  'REGION',
  'JURISDICTION',
  'CASE',
]);

export const unitStatusEnum = pgEnum('unit_status', [
  'PENDING_VERIFICATION',
  'ACTIVE',
  'SUSPENDED',
  'SURRENDERED',
  'CANCELLED',
]);

export const userStatusEnum = pgEnum('user_status', [
  'INVITED',
  'ACTIVE',
  'LOCKED',
  'DISABLED',
]);

export const authorisationStatusEnum = pgEnum('authorisation_status', [
  'PENDING',
  'ACTIVE',
  'REVOKED',
  'EXPIRED',
]);

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    username: text('username').notNull(),
    passwordHash: text('password_hash'),
    fullName: text('full_name').notNull(),
    designation: text('designation').notNull().default(''),
    email: text('email').notNull(),
    mobile: text('mobile').notNull(),
    status: userStatusEnum('status').notNull().default('INVITED'),
    failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('users_username_lower_uq').on(sql`lower(${table.username})`),
    uniqueIndex('users_email_lower_uq').on(sql`lower(${table.email})`),
    check(
      'users_failed_login_attempts_nonnegative_ck',
      sql`${table.failedLoginAttempts} >= 0`,
    ),
    check(
      'users_password_hash_for_active_users_ck',
      sql`${table.status} <> 'ACTIVE' OR ${table.passwordHash} IS NOT NULL`,
    ),
  ],
);

export const units = pgTable(
  'units',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    gidcUnitId: text('gidc_unit_id').notNull(),
    legalName: text('legal_name').notNull(),
    panEncrypted: text('pan_encrypted').notNull(),
    estateCode: text('estate_code').notNull(),
    jurisdictionCode: text('jurisdiction_code').notNull(),
    status: unitStatusEnum('status').notNull().default('PENDING_VERIFICATION'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('units_gidc_unit_id_lower_uq').on(
      sql`lower(${table.gidcUnitId})`,
    ),
    index('units_jurisdiction_status_idx').on(
      table.jurisdictionCode,
      table.status,
    ),
  ],
);

export const unitMemberships = pgTable(
  'unit_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => units.id, { onDelete: 'restrict' }),
    subRole: unitSubRoleEnum('sub_role').notNull(),
    department: text('department').notNull().default('ADMIN'),
    permissions: text('permissions').array(),
    grantedByUserId: uuid('granted_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    grantedAt: timestamp('granted_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revocationReason: text('revocation_reason'),
  },
  (table) => [
    uniqueIndex('unit_memberships_active_user_unit_uq')
      .on(table.userId, table.unitId)
      .where(sql`${table.revokedAt} IS NULL`),
    index('unit_memberships_unit_role_idx').on(table.unitId, table.subRole),
    check(
      'unit_memberships_expiry_after_grant_ck',
      sql`${table.expiresAt} IS NULL OR ${table.expiresAt} > ${table.grantedAt}`,
    ),
  ],
);

export const roleGrants = pgTable(
  'role_grants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    role: stakeholderRoleEnum('role').notNull(),
    scopeType: scopeTypeEnum('scope_type').notNull(),
    scopeId: text('scope_id'),
    grantedByUserId: uuid('granted_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    grantedAt: timestamp('granted_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    validFrom: timestamp('valid_from', { withTimezone: true })
      .notNull()
      .defaultNow(),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revocationReason: text('revocation_reason'),
  },
  (table) => [
    index('role_grants_user_active_idx').on(
      table.userId,
      table.role,
      table.validUntil,
    ),
    index('role_grants_scope_active_idx').on(
      table.scopeType,
      table.scopeId,
      table.role,
    ),
    check(
      'role_grants_global_scope_ck',
      sql`(${table.scopeType} = 'GLOBAL' AND ${table.scopeId} IS NULL) OR (${table.scopeType} <> 'GLOBAL' AND ${table.scopeId} IS NOT NULL)`,
    ),
    check(
      'role_grants_validity_ck',
      sql`${table.validUntil} IS NULL OR ${table.validUntil} > ${table.validFrom}`,
    ),
  ],
);

export const associateAuthorisations = pgTable(
  'associate_authorisations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    associateUserId: uuid('associate_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => units.id, { onDelete: 'restrict' }),
    services: text('services').array().notNull(),
    status: authorisationStatusEnum('status').notNull().default('PENDING'),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
    approvedByUserId: uuid('approved_by_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    eSignRef: text('esign_ref'),
    revokedByUserId: uuid('revoked_by_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('associate_authorisations_unit_status_idx').on(
      table.unitId,
      table.status,
    ),
    index('associate_authorisations_user_validity_idx').on(
      table.associateUserId,
      table.validFrom,
      table.validUntil,
    ),
    check(
      'associate_authorisations_validity_ck',
      sql`${table.validUntil} > ${table.validFrom}`,
    ),
    check(
      'associate_authorisations_approval_ck',
      sql`${table.status} <> 'ACTIVE' OR (${table.approvedByUserId} IS NOT NULL AND ${table.approvedAt} IS NOT NULL)`,
    ),
  ],
);

export const officerDelegations = pgTable(
  'officer_delegations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    fromUserId: uuid('from_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    toUserId: uuid('to_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    jurisdictionCode: text('jurisdiction_code').notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    index('officer_delegations_delegate_validity_idx').on(
      table.toUserId,
      table.validFrom,
      table.validUntil,
    ),
    check(
      'officer_delegations_different_users_ck',
      sql`${table.fromUserId} <> ${table.toUserId}`,
    ),
    check(
      'officer_delegations_validity_ck',
      sql`${table.validUntil} > ${table.validFrom}`,
    ),
  ],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    roleGrantId: uuid('role_grant_id')
      .notNull()
      .references(() => roleGrants.id, { onDelete: 'restrict' }),
    tokenHash: text('token_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('auth_sessions_token_hash_uq').on(table.tokenHash),
    index('auth_sessions_user_active_idx').on(table.userId, table.expiresAt),
    check(
      'auth_sessions_expiry_ck',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);

export const authLoginActivities = pgTable(
  'auth_login_activities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    username: text('username').notNull(),
    role: stakeholderRoleEnum('role').notNull(),
    action: text('action').notNull(),
    ipAddress: text('ip_address').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    details: text('details').notNull().default(''),
  },
  (table) => [
    index('auth_login_activities_user_time_idx').on(
      table.userId,
      table.occurredAt,
    ),
    index('auth_login_activities_time_idx').on(table.occurredAt),
    check(
      'auth_login_activities_action_ck',
      sql`${table.action} IN ('LOGIN_SUCCESS', 'LOGIN_OTP_SENT', 'LOGIN_FAILED', 'ACCESS_RECOVERY', 'LOGOUT')`,
    ),
  ],
);

export const authOtpChallenges = pgTable(
  'auth_otp_challenges',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    roleGrantId: uuid('role_grant_id')
      .notNull()
      .references(() => roleGrants.id, { onDelete: 'restrict' }),
    providerReference: text('provider_reference').notNull(),
    verificationAttempts: integer('verification_attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    index('auth_otp_challenges_user_expiry_idx').on(
      table.userId,
      table.expiresAt,
    ),
    check(
      'auth_otp_challenges_expiry_ck',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
    check(
      'auth_otp_challenges_attempts_nonnegative_ck',
      sql`${table.verificationAttempts} >= 0`,
    ),
  ],
);

export const authCredentialSetupTokens = pgTable(
  'auth_credential_setup_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('auth_credential_setup_tokens_hash_uq').on(table.tokenHash),
    index('auth_credential_setup_tokens_user_idx').on(
      table.userId,
      table.expiresAt,
    ),
    check(
      'auth_credential_setup_tokens_expiry_ck',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);

export const employeeRecords = pgTable(
  'employee_records',
  {
    id: text('id').primaryKey(),
    unitId: text('unit_id').notNull(),
    empCode: text('emp_code').notNull(),
    name: text('name').notNull(),
    email: text('email').notNull().default(''),
    mobile: text('mobile').notNull().default(''),
    address: text('address').notNull().default(''),
    designation: text('designation').notNull().default(''),
    department: text('department').notNull().default(''),
    gender: text('gender').notNull(),
    panEncrypted: text('pan_encrypted').notNull(),
    panFingerprint: text('pan_fingerprint').notNull(),
    joiningDate: text('joining_date').notNull(),
    leavingDate: text('leaving_date'),
    basicPay: numeric('basic_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    daPay: numeric('da_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    hraPay: numeric('hra_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    bonusPay: numeric('bonus_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    otherAllowancePay: numeric('other_allowance_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    exemptionCategory: text('exemption_category').notNull(),
    exemptionDocRef: text('exemption_doc_ref'),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('employee_records_unit_emp_code_uq').on(
      table.unitId,
      table.empCode,
    ),
    uniqueIndex('employee_records_active_pan_per_unit_uq')
      .on(table.unitId, table.panFingerprint)
      .where(sql`${table.status} = 'ACTIVE'`),
    index('employee_records_unit_status_idx').on(table.unitId, table.status),
    index('employee_records_pan_fingerprint_idx').on(table.panFingerprint),
    check(
      'employee_records_gender_ck',
      sql`${table.gender} IN ('MALE', 'FEMALE', 'OTHER')`,
    ),
    check(
      'employee_records_status_ck',
      sql`${table.status} IN ('ACTIVE', 'INACTIVE')`,
    ),
    check(
      'employee_records_nonnegative_pay_ck',
      sql`${table.basicPay} >= 0 AND ${table.daPay} >= 0 AND ${table.hraPay} >= 0 AND ${table.bonusPay} >= 0 AND ${table.otherAllowancePay} >= 0`,
    ),
  ],
);

export const employeeHistory = pgTable(
  'employee_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employeeRecords.id, { onDelete: 'cascade' }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    changedBy: text('changed_by').notNull(),
    summary: text('summary').notNull(),
  },
  (table) => [
    index('employee_history_employee_time_idx').on(
      table.employeeId,
      table.occurredAt,
    ),
  ],
);

export const monthlyPays = pgTable(
  'monthly_pays',
  {
    id: text('id').primaryKey(),
    unitId: text('unit_id').notNull(),
    period: text('period').notNull(),
    financialYear: text('financial_year').notNull().default('2026-27'),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employeeRecords.id, { onDelete: 'restrict' }),
    basicPay: numeric('basic_pay', { precision: 14, scale: 2, mode: 'number' })
      .notNull()
      .default(0),
    daPay: numeric('da_pay', { precision: 14, scale: 2, mode: 'number' })
      .notNull()
      .default(0),
    hraPay: numeric('hra_pay', { precision: 14, scale: 2, mode: 'number' })
      .notNull()
      .default(0),
    bonusPay: numeric('bonus_pay', { precision: 14, scale: 2, mode: 'number' })
      .notNull()
      .default(0),
    otherAllowancePay: numeric('other_allowance_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    })
      .notNull()
      .default(0),
    totalSalary: numeric('total_salary', {
      precision: 14,
      scale: 2,
      mode: 'number',
    })
      .notNull()
      .default(0),
    grossPay: numeric('gross_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    ptLiablePay: numeric('pt_liable_pay', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    arrears: numeric('arrears', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    lopDays: integer('lop_days').notNull(),
    totalDaysInMonth: integer('total_days_in_month').notNull(),
    exemptionCode: text('exemption_code').notNull(),
    exemptionDocRef: text('exemption_doc_ref'),
    computedPt: numeric('computed_pt', {
      precision: 14,
      scale: 2,
      mode: 'number',
    }).notNull(),
    ruleVersionUsed: text('rule_version_used').notNull(),
    calculationTrace: text('calculation_trace').array().notNull(),
    createdBy: text('created_by').notNull().default('system'),
    updatedBy: text('updated_by').notNull().default('system'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('monthly_pays_unit_period_employee_uq').on(
      table.unitId,
      table.period,
      table.employeeId,
    ),
    index('monthly_pays_unit_period_idx').on(table.unitId, table.period),
    check(
      'monthly_pays_period_ck',
      sql`${table.period} ~ '^\\d{4}-(0[1-9]|1[0-2])$'`,
    ),
    check(
      'monthly_pays_days_ck',
      sql`${table.lopDays} >= 0 AND ${table.totalDaysInMonth} BETWEEN 28 AND 31 AND ${table.lopDays} <= ${table.totalDaysInMonth}`,
    ),
    check(
      'monthly_pays_nonnegative_amounts_ck',
      sql`${table.grossPay} >= 0 AND ${table.ptLiablePay} >= 0 AND ${table.computedPt} >= 0`,
    ),
  ],
);

export const registrationApplications = pgTable(
  'registration_applications',
  {
    id: text('id').primaryKey(),
    applicationNo: text('application_no').notNull(),
    type: text('type').notNull(),
    unitId: text('unit_id').notNull(),
    unitName: text('unit_name').notNull(),
    applicantName: text('applicant_name').notNull(),
    panEncrypted: text('pan_encrypted').notNull(),
    panFingerprint: text('pan_fingerprint').notNull(),
    constitution: text('constitution').notNull(),
    estateId: text('estate_id').notNull(),
    jurisdictionId: text('jurisdiction_id').notNull(),
    address: text('address').notNull(),
    headcount: integer('headcount').notNull(),
    bankAccountEncrypted: text('bank_account_encrypted').notNull(),
    ifsc: text('ifsc').notNull(),
    signatoryName: text('signatory_name').notNull(),
    documents: jsonb('documents').notNull().default([]),
    status: text('status').notNull(),
    slaDeadline: timestamp('sla_deadline', { withTimezone: true }).notNull(),
    assignedOfficerId: text('assigned_officer_id'),
    preparedBy: text('prepared_by').notNull(),
    approvedBy: text('approved_by'),
    certificateNo: text('certificate_no'),
    qrCodeToken: text('qr_code_token'),
    timeline: jsonb('timeline').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('registration_applications_application_no_uq').on(table.applicationNo),
    index('registration_applications_unit_status_idx').on(table.unitId, table.status),
    index('registration_applications_jurisdiction_status_idx').on(table.jurisdictionId, table.status),
    index('registration_applications_pan_type_idx').on(table.panFingerprint, table.type),
    check(
      'registration_applications_type_ck',
      sql`${table.type} IN ('PTRC', 'PTEC', 'AMENDMENT', 'OWNERSHIP_CHANGE', 'SURRENDER')`,
    ),
    check(
      'registration_applications_status_ck',
      sql`${table.status} IN ('SUBMITTED', 'UNDER_SCRUTINY', 'QUERY_RAISED', 'REPLIED', 'APPROVED', 'REJECTED')`,
    ),
    check('registration_applications_headcount_ck', sql`${table.headcount} >= 0`),
  ],
);

export const certificates = pgTable(
  'certificates',
  {
    id: text('id').primaryKey(),
    certificateNo: text('certificate_no').notNull(),
    type: text('type').notNull(),
    unitId: text('unit_id').notNull(),
    unitName: text('unit_name').notNull(),
    applicationOrRefNo: text('application_or_ref_no').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    status: text('status').notNull(),
    simulationStatus: text('simulation_status'),
    qrToken: text('qr_token').notNull(),
    payloadSummary: text('payload_summary').notNull(),
  },
  (table) => [
    uniqueIndex('certificates_certificate_no_uq').on(table.certificateNo),
    uniqueIndex('certificates_qr_token_uq').on(table.qrToken),
    index('certificates_unit_issued_idx').on(table.unitId, table.issuedAt),
    check(
      'certificates_type_ck',
      sql`${table.type} IN ('PTRC', 'PTEC', 'ACKNOWLEDGEMENT', 'RECEIPT')`,
    ),
    check(
      'certificates_status_ck',
      sql`${table.status} IN ('VALID', 'CANCELLED', 'SURRENDERED')`,
    ),
  ],
);

export const ruleVersions = pgTable(
  'rule_versions',
  {
    id: text('id').primaryKey(),
    version: text('version').notNull(),
    effectiveFrom: text('effective_from').notNull(),
    effectiveTo: text('effective_to'),
    status: text('status').notNull(),
    ruleData: jsonb('rule_data').notNull(),
    preparedBy: text('prepared_by').notNull(),
    preparedAt: timestamp('prepared_at', { withTimezone: true }).notNull(),
    approvedBy: text('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    changeNote: text('change_note').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('rule_versions_version_uq').on(table.version),
    index('rule_versions_effective_status_idx').on(
      table.status,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    check(
      'rule_versions_status_ck',
      sql`${table.status} IN ('DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'ARCHIVED', 'REJECTED')`,
    ),
    check(
      'rule_versions_effective_dates_ck',
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} >= ${table.effectiveFrom}`,
    ),
  ],
);

export const gidcEstates = pgTable(
  'gidc_estates',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    nameEn: text('name_en').notNull(),
    nameGu: text('name_gu').notNull(),
    region: text('region').notNull(),
    jurisdictionId: text('jurisdiction_id').notNull(),
    district: text('district').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('gidc_estates_code_uq').on(table.code),
    index('gidc_estates_jurisdiction_idx').on(table.jurisdictionId),
  ],
);

export const gidcJurisdictions = pgTable(
  'gidc_jurisdictions',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    nameEn: text('name_en').notNull(),
    nameGu: text('name_gu').notNull(),
    region: text('region').notNull(),
    officerUserIds: jsonb('officer_user_ids').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [uniqueIndex('gidc_jurisdictions_code_uq').on(table.code)],
);

export const gidcUnitMasters = pgTable(
  'gidc_unit_masters',
  {
    id: text('id').primaryKey(),
    gidcUnitId: text('gidc_unit_id').notNull(),
    name: text('name').notNull(),
    estateId: text('estate_id').notNull(),
    plotNo: text('plot_no').notNull(),
    jurisdictionId: text('jurisdiction_id').notNull(),
    panEncrypted: text('pan_encrypted').notNull(),
    panFingerprint: text('pan_fingerprint').notNull(),
    constitution: text('constitution').notNull(),
    gstNumber: text('gst_number'),
    registrationDate: text('registration_date'),
    ptrcNumber: text('ptrc_number'),
    ptecNumber: text('ptec_number'),
    registeredHeadcount: integer('registered_headcount').notNull(),
    address: text('address').notNull(),
    bankAccountMasked: text('bank_account_masked').notNull(),
    ifsc: text('ifsc').notNull(),
    authorisedSignatoryName: text('authorised_signatory_name').notNull(),
    authorisedSignatoryMobile: text('authorised_signatory_mobile').notNull(),
    authorisedSignatoryEmail: text('authorised_signatory_email').notNull(),
    verifiedFirstLogin: boolean('verified_first_login').notNull().default(false),
    status: text('status').notNull(),
    requireUnitAdminApproval: boolean('require_unit_admin_approval')
      .notNull()
      .default(false),
    filingFrequency: text('filing_frequency').notNull().default('MONTHLY'),
    registrationMode: text('registration_mode').notNull().default('GIDC'),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('gidc_unit_masters_gidc_unit_id_uq').on(table.gidcUnitId),
    uniqueIndex('gidc_unit_masters_demo_code_uq')
      .on(sql`lower(${table.gidcUnitId})`)
      .where(sql`${table.registrationMode} = 'DEMO'`),
    uniqueIndex('gidc_unit_masters_demo_name_uq')
      .on(sql`lower(${table.name})`)
      .where(sql`${table.registrationMode} = 'DEMO'`),
    index('gidc_unit_masters_estate_status_idx').on(table.estateId, table.status),
    index('gidc_unit_masters_jurisdiction_status_idx').on(
      table.jurisdictionId,
      table.status,
    ),
    index('gidc_unit_masters_pan_fingerprint_idx').on(table.panFingerprint),
    check('gidc_unit_masters_headcount_ck', sql`${table.registeredHeadcount} >= 0`),
    check(
      'gidc_unit_masters_constitution_ck',
      sql`${table.constitution} IN ('PRIVATE_LIMITED', 'LLP', 'PARTNERSHIP', 'PROPRIETORSHIP', 'PUBLIC_LIMITED')`,
    ),
    check(
      'gidc_unit_masters_status_ck',
      sql`${table.status} IN ('ACTIVE', 'INACTIVE', 'SURRENDERED', 'CANCELLED', 'PENDING_REG')`,
    ),
    check(
      'gidc_unit_masters_registration_mode_ck',
      sql`${table.registrationMode} IN ('GIDC', 'DEMO')`,
    ),
  ],
);

export const auditLogEntries = pgTable(
  'audit_log_entries',
  {
    seq: integer('seq').primaryKey(),
    id: text('id').notNull(),
    timestamp: timestamp('occurred_at', { withTimezone: true }).notNull(),
    actorId: text('actor_id').notNull(),
    actorName: text('actor_name').notNull(),
    actorRole: text('actor_role').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    summary: text('summary').notNull(),
    source: text('source').notNull(),
    prevHash: text('prev_hash').notNull(),
    hash: text('hash').notNull(),
  },
  (table) => [
    uniqueIndex('audit_log_entries_id_uq').on(table.id),
    uniqueIndex('audit_log_entries_hash_uq').on(table.hash),
    index('audit_log_entries_actor_time_idx').on(table.actorId, table.timestamp),
    index('audit_log_entries_entity_idx').on(table.entityType, table.entityId),
  ],
);

export const unitLedgerEntries = pgTable(
  'unit_ledger_entries',
  {
    id: text('id').primaryKey(),
    unitId: text('unit_id').notNull(),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    entryType: text('entry_type').notNull(),
    referenceType: text('reference_type').notNull(),
    referenceId: text('reference_id').notNull(),
    description: text('description').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('unit_ledger_entries_unit_time_idx').on(table.unitId, table.createdAt),
    uniqueIndex('unit_ledger_entries_reference_uq').on(
      table.unitId,
      table.referenceType,
      table.referenceId,
      table.entryType,
    ),
    check(
      'unit_ledger_entries_type_ck',
      sql`${table.entryType} IN ('OPENING_BALANCE', 'CREDIT', 'DEBIT', 'ADJUSTMENT')`,
    ),
    check(
      'unit_ledger_entries_amount_ck',
      sql`${table.amount} <> 0 AND
        ((${table.entryType} IN ('OPENING_BALANCE', 'CREDIT', 'DEBIT') AND ${table.amount} > 0)
          OR ${table.entryType} = 'ADJUSTMENT')`,
    ),
  ],
);

export const workflowRecords = pgTable(
  'workflow_records',
  {
    entityType: text('entity_type').notNull(),
    recordId: text('record_id').notNull(),
    unitId: text('unit_id'),
    jurisdictionId: text('jurisdiction_id'),
    status: text('status'),
    payload: jsonb('payload').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('workflow_records_entity_id_uq').on(
      table.entityType,
      table.recordId,
    ),
    uniqueIndex('workflow_records_pt_statement_unit_period_uq')
      .on(table.unitId, sql`(${table.payload}->>'period')`)
      .where(sql`${table.entityType} = 'PT_STATEMENT'`),
    index('workflow_records_unit_type_idx').on(
      table.entityType,
      table.unitId,
      table.status,
    ),
    index('workflow_records_jurisdiction_type_idx').on(
      table.entityType,
      table.jurisdictionId,
      table.status,
    ),
    check(
      'workflow_records_entity_type_ck',
      sql`${table.entityType} IN ('PT_RETURN', 'PT_STATEMENT', 'HR_PT_SUBMISSION', 'EMPLOYEE_BANK', 'CERTIFICATE', 'CHALLAN', 'PAYMENT_EXCEPTION', 'DEMAND', 'SCRUTINY_CASE', 'REFUND_CLAIM', 'APPEAL', 'DEFAULTER', 'VAULT_DOCUMENT', 'NOTIFICATION', 'TEMPLATE', 'WORKFLOW_SLA', 'HELPDESK_TICKET')`,
    ),
    check(
      'workflow_records_payload_consistency_ck',
      sql`jsonb_typeof(${table.payload}) = 'object'
        AND ${table.recordId} <> ''
        AND ${table.payload}->>'id' = ${table.recordId}
        AND COALESCE(${table.payload}->>'unitId', '') = COALESCE(${table.unitId}, '')
        AND COALESCE(${table.payload}->>'jurisdictionId', '') = COALESCE(${table.jurisdictionId}, '')
        AND COALESCE(${table.payload}->>'status', '') = COALESCE(${table.status}, '')`,
    ),
  ],
);

export const ptPayments = pgTable(
  'pt_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    unitId: text('unit_id').notNull(),
    statementId: text('statement_id').notNull(),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    employeeCount: integer('employee_count').notNull(),
    paymentMode: text('payment_mode').notNull(),
    status: text('status').notNull().default('PENDING'),
    idempotencyKey: text('idempotency_key').notNull(),
    transactionId: text('transaction_id').notNull(),
    receiptNumber: text('receipt_number'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('pt_payments_unit_idempotency_uq').on(
      table.unitId,
      table.idempotencyKey,
    ),
    uniqueIndex('pt_payments_transaction_id_uq').on(table.transactionId),
    uniqueIndex('pt_payments_receipt_number_uq').on(table.receiptNumber),
    index('pt_payments_unit_status_idx').on(table.unitId, table.status),
    check('pt_payments_amount_ck', sql`${table.amount} >= 0`),
    check('pt_payments_employee_count_ck', sql`${table.employeeCount} > 0`),
    check(
      'pt_payments_status_ck',
      sql`${table.status} IN ('PENDING', 'SUCCESS', 'FAILED')`,
    ),
    check(
      'pt_payments_mode_ck',
      sql`${table.paymentMode} IN ('UPI', 'CARD', 'NET_BANKING')`,
    ),
  ],
);

export const ptStatementLines = pgTable(
  'pt_statement_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    unitId: text('unit_id').notNull(),
    statementId: text('statement_id').notNull(),
    lineNumber: integer('line_number').notNull(),
    employeeName: text('employee_name').notNull(),
    ptAmount: numeric('pt_amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    status: text('status').notNull().default('UNPAID'),
    paymentId: uuid('payment_id').references(() => ptPayments.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('pt_statement_lines_unit_statement_line_uq').on(
      table.unitId,
      table.statementId,
      table.lineNumber,
    ),
    index('pt_statement_lines_unit_statement_idx').on(
      table.unitId,
      table.statementId,
    ),
    index('pt_statement_lines_unit_status_idx').on(table.unitId, table.status),
    check('pt_statement_lines_pt_amount_ck', sql`${table.ptAmount} >= 0`),
    check(
      'pt_statement_lines_status_ck',
      sql`${table.status} IN ('UNPAID', 'PENDING', 'PAID')`,
    ),
  ],
);

export const ptReceiptSequences = pgTable(
  'pt_receipt_sequences',
  {
    unitId: text('unit_id').primaryKey(),
    nextReceiptNumber: integer('next_receipt_number').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'pt_receipt_sequences_next_number_ck',
      sql`${table.nextReceiptNumber} > 0`,
    ),
  ],
);

export const schema = {
  users,
  units,
  unitMemberships,
  roleGrants,
  associateAuthorisations,
  officerDelegations,
  authSessions,
  authLoginActivities,
  authOtpChallenges,
  authCredentialSetupTokens,
  employeeRecords,
  employeeHistory,
  monthlyPays,
  registrationApplications,
  certificates,
  ruleVersions,
  gidcEstates,
  gidcJurisdictions,
  gidcUnitMasters,
  auditLogEntries,
  unitLedgerEntries,
  workflowRecords,
  ptPayments,
  ptStatementLines,
  ptReceiptSequences,
};
