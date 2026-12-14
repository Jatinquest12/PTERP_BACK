import { createHash } from 'node:crypto';
import type { StakeholderRole } from '../common/types.js';

function stableUuid(value: string): string {
  const bytes = createHash('sha256')
    .update(`pterp-demo-v1:${value}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const YADAV_DEMO_ACCOUNT_ID = stableUuid('user:yadav@admin.com');

export const DEMO_ACCOUNT_ROLES = {
  'yadav@admin.com': 'UNIT',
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
