import type { StakeholderRole } from '../common/types.js';

export const DEMO_ACCOUNT_ROLES = {
  'unit@admin.com': 'UNIT',
  'associate@admin.com': 'ASSOCIATE',
  'pto@admin.com': 'PT_OFFICER',
  'appeal@admin.com': 'APPELLATE_AUTHORITY',
  'gidc@admin.com': 'GIDC_ADMIN_OFFICER',
  'accounts@admin.com': 'ACCOUNTS_OFFICER',
  'auditor@admin.com': 'LEADERSHIP_AUDITOR',
  'sysadmin@admin.com': 'SYSTEM_ADMIN',
  'helpdesk@admin.com': 'HELPDESK',
} as const satisfies Record<string, StakeholderRole>;
