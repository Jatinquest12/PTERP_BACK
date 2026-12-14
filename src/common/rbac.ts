import type {
  DepartmentCode,
  RbacAction,
  RbacFunction,
  StakeholderRole,
  UnitPermission,
  UnitSubRole,
  UserAccount,
} from './types.js';

export const ALL_UNIT_PERMISSIONS: readonly UnitPermission[] = [
  'EMPLOYEES_VIEW',
  'EMPLOYEES_CREATE',
  'EMPLOYEES_EDIT',
  'EMPLOYEES_IMPORT',
  'SALARY_MANAGE',
  'PT_CALCULATE',
  'PT_STATEMENT_GENERATE',
  'PT_STATEMENT_SUBMIT',
  'PT_PAYMENT_VIEW',
  'ACCOUNTS_SUBMISSIONS_VIEW',
  'ACCOUNTS_STATEMENT_REVIEW',
  'ACCOUNTS_CHALLAN_MANAGE',
  'ACCOUNTS_PAYMENT_INITIATE',
  'ACCOUNTS_PAYMENT_HISTORY',
  'ACCOUNTS_RECEIPT_DOWNLOAD',
  'UNIT_USERS_MANAGE',
  'UNIT_ROLES_MANAGE',
  'UNIT_REPORTS_VIEW',
];

const HR_DEFAULT_PERMISSIONS: UnitPermission[] = [
  'EMPLOYEES_VIEW',
  'EMPLOYEES_CREATE',
  'EMPLOYEES_EDIT',
  'EMPLOYEES_IMPORT',
  'SALARY_MANAGE',
  'PT_CALCULATE',
  'PT_STATEMENT_GENERATE',
  'PT_STATEMENT_SUBMIT',
  'PT_PAYMENT_VIEW',
  'UNIT_REPORTS_VIEW',
];

const ACCOUNTS_ADMIN_DEFAULT_PERMISSIONS: UnitPermission[] = [
  'ACCOUNTS_SUBMISSIONS_VIEW',
  'ACCOUNTS_STATEMENT_REVIEW',
  'ACCOUNTS_CHALLAN_MANAGE',
  'ACCOUNTS_PAYMENT_INITIATE',
  'ACCOUNTS_PAYMENT_HISTORY',
  'ACCOUNTS_RECEIPT_DOWNLOAD',
  'PT_PAYMENT_VIEW',
  'UNIT_REPORTS_VIEW',
];

const ACCOUNTS_EXECUTIVE_DEFAULT_PERMISSIONS: UnitPermission[] = [
  'ACCOUNTS_SUBMISSIONS_VIEW',
  'ACCOUNTS_STATEMENT_REVIEW',
  'ACCOUNTS_CHALLAN_MANAGE',
  'ACCOUNTS_PAYMENT_HISTORY',
  'ACCOUNTS_RECEIPT_DOWNLOAD',
  'PT_PAYMENT_VIEW',
  'UNIT_REPORTS_VIEW',
];

const HR_VIEWER_DEFAULT_PERMISSIONS: UnitPermission[] = [
  'EMPLOYEES_VIEW',
  'PT_PAYMENT_VIEW',
  'UNIT_REPORTS_VIEW',
];

const ACCOUNTS_VIEWER_DEFAULT_PERMISSIONS: UnitPermission[] = [
  'ACCOUNTS_SUBMISSIONS_VIEW',
  'ACCOUNTS_PAYMENT_HISTORY',
  'PT_PAYMENT_VIEW',
  'UNIT_REPORTS_VIEW',
];

const UNIT_ADMIN_DEFAULT_PERMISSIONS: UnitPermission[] = [
  'UNIT_USERS_MANAGE',
  'UNIT_ROLES_MANAGE',
  'EMPLOYEES_VIEW',
  'PT_PAYMENT_VIEW',
  'ACCOUNTS_SUBMISSIONS_VIEW',
  'ACCOUNTS_PAYMENT_HISTORY',
  'ACCOUNTS_RECEIPT_DOWNLOAD',
  'UNIT_REPORTS_VIEW',
];

export const DEFAULT_UNIT_PERMISSIONS: Record<UnitSubRole, UnitPermission[]> = {
  SIGNATORY: [...ALL_UNIT_PERMISSIONS],
  UNIT_ADMIN: UNIT_ADMIN_DEFAULT_PERMISSIONS,
  PAYROLL_HR: HR_DEFAULT_PERMISSIONS,
  HR_ADMIN: HR_DEFAULT_PERMISSIONS,
  HR_EXECUTIVE: [
    'EMPLOYEES_VIEW',
    'EMPLOYEES_CREATE',
    'EMPLOYEES_EDIT',
    'EMPLOYEES_IMPORT',
    'SALARY_MANAGE',
    'PT_CALCULATE',
    'PT_STATEMENT_GENERATE',
    'PT_PAYMENT_VIEW',
  ],
  HR_VIEWER: HR_VIEWER_DEFAULT_PERMISSIONS,
  ACCOUNTS: ACCOUNTS_ADMIN_DEFAULT_PERMISSIONS,
  ACCOUNTS_ADMIN: ACCOUNTS_ADMIN_DEFAULT_PERMISSIONS,
  ACCOUNTS_EXECUTIVE: ACCOUNTS_EXECUTIVE_DEFAULT_PERMISSIONS,
  ACCOUNTS_VIEWER: ACCOUNTS_VIEWER_DEFAULT_PERMISSIONS,
};

export function defaultDepartmentForSubRole(subRole?: UnitSubRole): DepartmentCode {
  if (!subRole) return 'ADMIN';
  if (['PAYROLL_HR', 'HR_ADMIN', 'HR_EXECUTIVE', 'HR_VIEWER'].includes(subRole)) return 'HR';
  if (['ACCOUNTS', 'ACCOUNTS_ADMIN', 'ACCOUNTS_EXECUTIVE', 'ACCOUNTS_VIEWER'].includes(subRole)) {
    return 'ACCOUNTS';
  }
  return 'ADMIN';
}

export function resolveUnitPermissions(user: Pick<UserAccount, 'role' | 'subRole' | 'unitPermissions'>): UnitPermission[] {
  if (user.role !== 'UNIT') return [];
  if (user.unitPermissions && user.unitPermissions.length > 0) {
    // Hard invariant: HR roles must never hold payment initiation permission
    if (
      user.subRole &&
      ['PAYROLL_HR', 'HR_ADMIN', 'HR_EXECUTIVE', 'HR_VIEWER'].includes(user.subRole)
    ) {
      return user.unitPermissions.filter(
        (perm) => perm !== 'ACCOUNTS_PAYMENT_INITIATE',
      );
    }
    return user.unitPermissions;
  }
  return DEFAULT_UNIT_PERMISSIONS[user.subRole ?? 'SIGNATORY'];
}

export function hasUnitPermission(
  user: Pick<UserAccount, 'role' | 'subRole' | 'unitPermissions'>,
  permission: UnitPermission,
): boolean {
  if (user.role !== 'UNIT') return true;
  return resolveUnitPermissions(user).includes(permission);
}

export const RBAC_MATRIX: Record<StakeholderRole, Record<RbacFunction, RbacAction>> = {
  UNIT: {
    REGISTRATION: 'S',
    EMPLOYEE_MASTER: 'S',
    RETURN_FILING: 'S',
    PAYMENT_CHALLAN: 'S',
    SCRUTINY_ASSESSMENT: 'S',
    REFUND: 'S',
    APPEAL: 'S',
    DEFAULTERS_RECOVERY: 'NONE',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'S',
    REPORTS: 'V',
  },
  ASSOCIATE: {
    REGISTRATION: 'P',
    EMPLOYEE_MASTER: 'P',
    RETURN_FILING: 'P',
    PAYMENT_CHALLAN: 'P',
    SCRUTINY_ASSESSMENT: 'P',
    REFUND: 'P',
    APPEAL: 'P',
    DEFAULTERS_RECOVERY: 'NONE',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'NONE',
    REPORTS: 'V',
  },
  PT_OFFICER: {
    REGISTRATION: 'A',
    EMPLOYEE_MASTER: 'V',
    RETURN_FILING: 'V',
    PAYMENT_CHALLAN: 'V',
    SCRUTINY_ASSESSMENT: 'A',
    REFUND: 'A',
    APPEAL: 'V',
    DEFAULTERS_RECOVERY: 'A',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'NONE',
    REPORTS: 'V',
  },
  APPELLATE_AUTHORITY: {
    REGISTRATION: 'NONE',
    EMPLOYEE_MASTER: 'NONE',
    RETURN_FILING: 'NONE',
    PAYMENT_CHALLAN: 'NONE',
    SCRUTINY_ASSESSMENT: 'V',
    REFUND: 'NONE',
    APPEAL: 'A',
    DEFAULTERS_RECOVERY: 'NONE',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'NONE',
    REPORTS: 'V',
  },
  GIDC_ADMIN_OFFICER: {
    REGISTRATION: 'V',
    EMPLOYEE_MASTER: 'V',
    RETURN_FILING: 'V',
    PAYMENT_CHALLAN: 'V',
    SCRUTINY_ASSESSMENT: 'V',
    REFUND: 'V',
    APPEAL: 'V',
    DEFAULTERS_RECOVERY: 'V',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'NONE',
    REPORTS: 'V',
  },
  ACCOUNTS_OFFICER: {
    REGISTRATION: 'NONE',
    EMPLOYEE_MASTER: 'NONE',
    RETURN_FILING: 'V',
    PAYMENT_CHALLAN: 'A',
    SCRUTINY_ASSESSMENT: 'NONE',
    REFUND: 'A',
    APPEAL: 'NONE',
    DEFAULTERS_RECOVERY: 'V',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'NONE',
    REPORTS: 'V',
  },
  LEADERSHIP_AUDITOR: {
    REGISTRATION: 'V',
    EMPLOYEE_MASTER: 'NONE',
    RETURN_FILING: 'V',
    PAYMENT_CHALLAN: 'V',
    SCRUTINY_ASSESSMENT: 'V',
    REFUND: 'V',
    APPEAL: 'V',
    DEFAULTERS_RECOVERY: 'V',
    RULE_TABLES_MASTERS: 'V',
    USERS_ROLES_DELEGATION: 'V',
    REPORTS: 'V',
  },
  SYSTEM_ADMIN: {
    REGISTRATION: 'NONE',
    EMPLOYEE_MASTER: 'NONE',
    RETURN_FILING: 'NONE',
    PAYMENT_CHALLAN: 'NONE',
    SCRUTINY_ASSESSMENT: 'NONE',
    REFUND: 'NONE',
    APPEAL: 'NONE',
    DEFAULTERS_RECOVERY: 'NONE',
    RULE_TABLES_MASTERS: 'M',
    USERS_ROLES_DELEGATION: 'M',
    REPORTS: 'NONE',
  },
  HELPDESK: {
    REGISTRATION: 'NONE',
    EMPLOYEE_MASTER: 'NONE',
    RETURN_FILING: 'NONE',
    PAYMENT_CHALLAN: 'NONE',
    SCRUTINY_ASSESSMENT: 'NONE',
    REFUND: 'NONE',
    APPEAL: 'NONE',
    DEFAULTERS_RECOVERY: 'NONE',
    RULE_TABLES_MASTERS: 'NONE',
    USERS_ROLES_DELEGATION: 'NONE',
    REPORTS: 'NONE',
  },
};

export function getRolePermission(role: StakeholderRole, fn: RbacFunction): RbacAction {
  return RBAC_MATRIX[role][fn];
}

export function canPerformAction(
  role: StakeholderRole,
  fn: RbacFunction,
  allowedActions: RbacAction[],
): boolean {
  const act = getRolePermission(role, fn);
  return act !== 'NONE' && allowedActions.includes(act);
}

/**
 * EM-08: PAN and personal data shall be masked for roles that do not need them.
 * Only UNIT (own unit), ASSOCIATE (authorised units), PT_OFFICER (assessment/scrutiny)
 * see full PAN; others receive masked PAN (e.g., ABCDE****F).
 */
export function shouldMaskPan(role: StakeholderRole): boolean {
  return !['UNIT', 'ASSOCIATE', 'PT_OFFICER'].includes(role);
}

export function maskPan(pan: string, role?: StakeholderRole): string {
  if (!pan) return '';
  if (role && !shouldMaskPan(role)) {
    return pan;
  }
  if (pan.length < 6) return '****';
  return `${pan.slice(0, 4)}****${pan.slice(-2)}`;
}

/**
 * Maker-checker separation of duties (Section 6):
 * The person who prepares a filing, order, refund or rule change cannot approve it.
 */
export function assertMakerChecker(preparedBy: string, approverId: string, contextLabel: string): void {
  if (preparedBy === approverId) {
    throw new Error(
      `Maker-checker violation for ${contextLabel}: preparer (${preparedBy}) cannot approve their own submission.`,
    );
  }
}

export function sanitizeUser(user: UserAccount) {
  const { password: _password, ...safe } = user;
  if (safe.role === 'UNIT') {
    return {
      ...safe,
      department: safe.department ?? defaultDepartmentForSubRole(safe.subRole),
      unitPermissions: resolveUnitPermissions(safe),
    };
  }
  return safe;
}
