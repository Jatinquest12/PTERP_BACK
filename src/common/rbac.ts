import type {
  RbacAction,
  RbacFunction,
  StakeholderRole,
  UserAccount,
} from './types.js';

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
  return safe;
}
