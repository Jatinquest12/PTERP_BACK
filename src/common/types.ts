export type StakeholderRole =
  | 'UNIT'
  | 'ASSOCIATE'
  | 'PT_OFFICER'
  | 'APPELLATE_AUTHORITY'
  | 'GIDC_ADMIN_OFFICER'
  | 'ACCOUNTS_OFFICER'
  | 'LEADERSHIP_AUDITOR'
  | 'SYSTEM_ADMIN'
  | 'HELPDESK';

export type UnitSubRole =
  | 'SIGNATORY'
  | 'PAYROLL_HR'
  | 'ACCOUNTS'
  | 'UNIT_ADMIN'
  | 'HR_ADMIN'
  | 'HR_EXECUTIVE'
  | 'HR_VIEWER'
  | 'ACCOUNTS_ADMIN'
  | 'ACCOUNTS_EXECUTIVE'
  | 'ACCOUNTS_VIEWER';

export type DepartmentCode = 'ADMIN' | 'HR' | 'ACCOUNTS';

export type UnitPermission =
  | 'EMPLOYEES_VIEW'
  | 'EMPLOYEES_CREATE'
  | 'EMPLOYEES_EDIT'
  | 'EMPLOYEES_IMPORT'
  | 'SALARY_MANAGE'
  | 'PT_CALCULATE'
  | 'PT_STATEMENT_GENERATE'
  | 'PT_STATEMENT_SUBMIT'
  | 'PT_PAYMENT_VIEW'
  | 'ACCOUNTS_SUBMISSIONS_VIEW'
  | 'ACCOUNTS_STATEMENT_REVIEW'
  | 'ACCOUNTS_CHALLAN_MANAGE'
  | 'ACCOUNTS_PAYMENT_INITIATE'
  | 'ACCOUNTS_PAYMENT_HISTORY'
  | 'ACCOUNTS_RECEIPT_DOWNLOAD'
  | 'UNIT_USERS_MANAGE'
  | 'UNIT_ROLES_MANAGE'
  | 'UNIT_REPORTS_VIEW';

export type PriorityLevel = 'M' | 'S' | 'C';

export type LanguageCode = 'en' | 'gu';

export type RbacFunction =
  | 'REGISTRATION'
  | 'EMPLOYEE_MASTER'
  | 'RETURN_FILING'
  | 'PAYMENT_CHALLAN'
  | 'SCRUTINY_ASSESSMENT'
  | 'REFUND'
  | 'APPEAL'
  | 'DEFAULTERS_RECOVERY'
  | 'RULE_TABLES_MASTERS'
  | 'USERS_ROLES_DELEGATION'
  | 'REPORTS';

export type RbacAction = 'S' | 'P' | 'V' | 'A' | 'M' | 'NONE';

export interface UserAccount {
  id: string;
  username: string;
  password: string;
  fullName: string;
  role: StakeholderRole;
  subRole?: UnitSubRole;
  department?: DepartmentCode;
  unitPermissions?: UnitPermission[];
  unitId?: string;
  jurisdictionId?: string;
  region?: string;
  email: string;
  mobile: string;
  designation: string;
  active: boolean;
  locked: boolean;
  failedAttempts: number;
  lastLoginAt?: string;
  createdAt: string;
}

export interface AssociateAuthorisation {
  id: string;
  unitId: string;
  associateUserId: string;
  associateName: string;
  services: Array<'EMPLOYEE_MASTER' | 'RETURN_PREPARATION' | 'PAYMENT_PREP' | 'REFUND_PREP' | 'SCRUTINY_REPLY'>;
  validFrom: string;
  validTo: string;
  status: 'PENDING' | 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  eSignRef?: string;
  approvedBy?: string;
  approvedAt?: string;
  revokedAt?: string;
  createdAt: string;
}

export interface OfficerDelegation {
  id: string;
  fromUserId: string;
  fromUserName: string;
  toUserId: string;
  toUserName: string;
  role: StakeholderRole;
  jurisdictionId?: string;
  validFrom: string;
  validTo: string;
  reason: string;
  status: 'ACTIVE' | 'ENDED';
  createdAt: string;
}

export interface LoginActivity {
  id: string;
  userId: string;
  username: string;
  role: StakeholderRole;
  action: 'LOGIN_SUCCESS' | 'LOGIN_OTP_SENT' | 'LOGIN_FAILED' | 'ACCESS_RECOVERY' | 'LOGOUT';
  ipAddress: string;
  timestamp: string;
  details: string;
}

export interface EstateMaster {
  id: string;
  code: string;
  nameEn: string;
  nameGu: string;
  region: string;
  jurisdictionId: string;
  district: string;
}

export interface JurisdictionMaster {
  id: string;
  code: string;
  nameEn: string;
  nameGu: string;
  region: string;
  officerUserIds: string[];
}

export interface UnitMaster {
  id: string;
  gidcUnitId: string;
  name: string;
  estateId: string;
  plotNo: string;
  jurisdictionId: string;
  pan: string;
  constitution: 'PRIVATE_LIMITED' | 'LLP' | 'PARTNERSHIP' | 'PROPRIETORSHIP' | 'PUBLIC_LIMITED';
  gstNumber?: string;
  registrationDate?: string;
  ptrcNumber?: string;
  ptecNumber?: string;
  registeredHeadcount: number;
  address: string;
  bankAccountMasked: string;
  ifsc: string;
  authorisedSignatoryName: string;
  authorisedSignatoryMobile: string;
  authorisedSignatoryEmail: string;
  verifiedFirstLogin: boolean;
  status: 'ACTIVE' | 'INACTIVE' | 'SURRENDERED' | 'CANCELLED' | 'PENDING_REG';
  requireUnitAdminApproval?: boolean;
  filingFrequency?: 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | 'ANNUAL';
  history?: Array<{ at: string; by: string; action: string; summary: string }>;
}

export interface SlabRule {
  id: string;
  category: 'PTRC_SALARIED' | 'PTEC_DIRECTOR' | 'PTEC_PARTNER' | 'PTEC_SELF_EMPLOYED';
  gender: 'ALL' | 'MALE' | 'FEMALE';
  lowerLimit: number;
  upperLimit: number;
  monthlyTax: number;
  annualFixedTax?: number;
  specialMonth?: number; // 1-12 e.g. 2 (Feb) or 3 (Mar)
  specialMonthTax?: number;
}

export interface PayHeadRule {
  code: string;
  labelEn: string;
  labelGu: string;
  ptLiable: boolean;
}

export interface ExemptionRule {
  code: string;
  labelEn: string;
  labelGu: string;
  requiredDocument: string;
}

export interface DueDateRule {
  returnType: 'MONTHLY' | 'ANNUAL' | 'PTEC_ANNUAL';
  dueDayOfMonth: number;
  annualDueMonth?: number;
  graceDays: number;
}

export interface LateFeeInterestRule {
  lateFeeBasis: 'PER_MONTH' | 'PER_DAY' | 'FLAT';
  lateFeeRate: number;
  lateFeeMin: number;
  lateFeeMax: number;
  interestRatePercentPerMonth: number;
}

export interface RiskRuleConfig {
  id: string;
  code: string;
  name: string;
  enabled: boolean;
  thresholdPercent?: number;
  thresholdCount?: number;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface RuleVersion {
  id: string;
  version: string;
  effectiveFrom: string;
  effectiveTo?: string;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'ACTIVE' | 'ARCHIVED' | 'REJECTED';
  annualCap: number;
  partMonthMinDays: number;
  roundingMode: 'NEAREST_RUPEE' | 'FLOOR' | 'CEIL';
  slabs: SlabRule[];
  payHeads: PayHeadRule[];
  exemptions: ExemptionRule[];
  dueDates: DueDateRule[];
  lateFeeInterest: LateFeeInterestRule;
  formChallanCodes: {
    ptrcFormName: string;
    ptecFormName: string;
    returnFormName: string;
    challanHeadCode: string;
  };
  riskRules: RiskRuleConfig[];
  preparedBy: string;
  preparedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  changeNote: string;
}

export interface RegistrationApplication {
  id: string;
  applicationNo: string;
  type: 'PTRC' | 'PTEC' | 'AMENDMENT' | 'OWNERSHIP_CHANGE' | 'SURRENDER';
  unitId: string;
  unitName: string;
  applicantName: string;
  pan: string;
  constitution: string;
  estateId: string;
  jurisdictionId: string;
  address: string;
  headcount: number;
  bankAccount: string;
  ifsc: string;
  signatoryName: string;
  documents: Array<{
    docType: string;
    fileName: string;
    fileSizeKb: number;
    mimeType: string;
    uploadedAt: string;
  }>;
  status:
    | 'SUBMITTED'
    | 'UNDER_SCRUTINY'
    | 'QUERY_RAISED'
    | 'REPLIED'
    | 'APPROVED'
    | 'REJECTED';
  slaDeadline: string;
  assignedOfficerId?: string;
  preparedBy: string;
  approvedBy?: string;
  certificateNo?: string;
  qrCodeToken?: string;
  timeline: Array<{
    at: string;
    actorId: string;
    actorName: string;
    action: string;
    note: string;
  }>;
  createdAt: string;
}

export interface CertificateRecord {
  id: string;
  certificateNo: string;
  type: 'PTRC' | 'PTEC' | 'ACKNOWLEDGEMENT' | 'RECEIPT';
  unitId: string;
  unitName: string;
  applicationOrRefNo: string;
  issuedAt: string;
  validUntil?: string;
  status: 'VALID' | 'CANCELLED' | 'SURRENDERED';
  simulationStatus?: 'SIMULATED';
  qrToken: string;
  payloadSummary: string;
}

export interface EmployeeRecord {
  id: string;
  unitId: string;
  empCode: string;
  name: string;
  email?: string;
  mobile?: string;
  address?: string;
  designation?: string;
  department?: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER';
  pan: string;
  joiningDate: string;
  leavingDate?: string;
  payHeads: {
    basic: number;
    da: number;
    hra: number;
    bonus: number;
    otherAllowance: number;
  };
  exemptionCategory: string; // 'NONE' or exemption code
  exemptionDocRef?: string;
  status: 'ACTIVE' | 'INACTIVE';
  duplicatePanFlag?: {
    flagged: boolean;
    otherUnitIds: string[];
  };
  history: Array<{
    at: string;
    by: string;
    summary: string;
  }>;
}

export interface EmployeeMonthlyPay {
  id: string;
  unitId: string;
  period: string; // YYYY-MM
  financialYear?: string;
  employeeId: string;
  basicPay?: number;
  daPay?: number;
  hraPay?: number;
  bonusPay?: number;
  otherAllowancePay?: number;
  totalSalary?: number;
  grossPay: number;
  ptLiablePay: number;
  arrears: number;
  lopDays: number;
  totalDaysInMonth: number;
  exemptionCode: string;
  exemptionDocRef?: string;
  computedPt: number;
  ruleVersionUsed: string;
  calculationTrace: string[];
  createdBy?: string;
  updatedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ReturnValidationIssue {
  code: string;
  severity: 'ERROR' | 'WARNING';
  messageEn: string;
  messageGu: string;
}

export interface PtReturnRecord {
  id: string;
  acknowledgementNo?: string;
  unitId: string;
  unitName: string;
  jurisdictionId: string;
  period: string; // YYYY-MM or FY-YYYY
  returnType: 'MONTHLY' | 'ANNUAL' | 'NIL' | 'REVISED';
  originalReturnId?: string;
  employeeCount: number;
  exemptCount: number;
  employeeBreakdown: Array<{
    employeeId: string;
    empCode: string;
    name: string;
    pan: string;
    ptLiablePay: number;
    lopDays: number;
    arrears: number;
    exemptionCode: string;
    computedPt: number;
    trace: string[];
  }>;
  grossPtTax: number;
  creditBroughtForward: number;
  lateFee: number;
  interest: number;
  netPayable: number;
  differenceAmount?: number;
  ruleVersionUsed: string;
  validationIssues: ReturnValidationIssue[];
  riskFlags: string[];
  status:
    | 'DRAFT'
    | 'PENDING_SIGNATORY'
    | 'FILED_UNPAID'
    | 'FILED_PAID'
    | 'UNDER_SCRUTINY'
    | 'CLOSED';
  periodLocked: boolean;
  preparedBy: string;
  preparedAt: string;
  signedBy?: string;
  signedAt?: string;
  eSignRef?: string;
  simulationStatus?: 'SIMULATED';
  qrToken?: string;
}

export interface ChallanRecord {
  id: string;
  challanNo: string;
  unitId: string;
  unitName: string;
  returnId?: string;
  ptStatementId?: string;
  projectName?: string;
  employeeCount?: number;
  totalWages?: number;
  period: string;
  challanHeadCode: string;
  taxAmount: number;
  lateFee: number;
  interest: number;
  penalty: number;
  creditAdjusted: number;
  totalAmount: number;
  validUntil: string;
  status: 'CREATED' | 'PENDING_BANK' | 'PAID' | 'FAILED' | 'EXPIRED';
  simulationStatus?: 'SIMULATED';
  paymentMode?: 'GRAS_TREASURY' | 'NETBANKING' | 'UPI_GATEWAY' | 'BANK_CHALLAN';
  gatewayRef?: string;
  receiptNo?: string;
  qrToken?: string;
  reconciled: boolean;
  reconciledAt?: string;
  reconciledBy?: string;
  createdBy: string;
  createdAt: string;
  paidAt?: string;
}

export type HrPtSubmissionStatus =
  | 'DRAFT'
  | 'CALCULATED'
  | 'PENDING_UNIT_ADMIN'
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAYMENT_PENDING'
  | 'PAYMENT_INITIATED'
  | 'PAID'
  | 'PAYMENT_FAILED'
  | 'REVISED';

export interface EmployeeBankProfile {
  id: string;
  unitId: string;
  employeeId: string;
  empCode: string;
  employeeName: string;
  bankAccountNo?: string;
  ifscCode?: string;
  bankName?: string;
  lastPeriod?: string;
  netPayableSalary?: number;
  payableDays?: number;
  pfDeduction?: number;
  esicDeduction?: number;
  extractedPt?: number;
  updatedAt: string;
}

export interface HrPtSubmissionEmployeeItem {
  employeeId: string;
  empCode: string;
  name: string;
  designation?: string;
  department?: string;
  payHeadsSnapshot?: EmployeeRecord['payHeads'];
  arrears?: number;
  lopDays?: number;
  payableDays?: number;
  grossMonthlyPay: number;
  ptLiablePay: number;
  netPayableSalary?: number;
  pfDeduction?: number;
  esicDeduction?: number;
  bankAccountNo?: string;
  ifscCode?: string;
  bankName?: string;
  computedPt: number;
  sheetExtractedPt?: number;
  ptVariance?: number;
  ptVarianceReason?: string;
  exemptionCode: string;
  trace: string[];
}

export interface HrPtSubmissionRecord {
  id: string;
  submissionNo: string;
  unitId: string;
  unitName: string;
  gidcUnitId: string;
  estateName: string;
  financialYear: string;
  period: string;
  ruleVersionUsed: string;
  totalEmployees: number;
  applicableEmployees: number;
  exemptedEmployees: number;
  totalSalary: number;
  totalNetPayableSalary?: number;
  totalSheetExtractedPt?: number;
  totalPtLiability: number;
  lateFee: number;
  interest: number;
  creditAdjusted: number;
  finalPayableAmount: number;
  status: HrPtSubmissionStatus;
  salaryApprovalStatus?: 'NOT_SUBMITTED' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'PAID';
  salaryApprovedByUserId?: string;
  salaryApprovedByName?: string;
  salaryApprovedAt?: string;
  salaryRejectionReason?: string;
  salaryPaymentStatus?: 'UNPAID' | 'PAID' | 'FAILED';
  salaryPaymentMode?: 'NEFT_RTGS' | 'IMPS' | 'BANK_TRANSFER' | 'UPI';
  salaryPaymentTransactionId?: string;
  salaryReceiptNo?: string;
  salaryPaidAt?: string;
  salaryPaidByUserId?: string;
  salaryPaidByName?: string;
  revisionNumber: number;
  revisionReason?: string;
  previousSubmissionId?: string;
  employees: HrPtSubmissionEmployeeItem[];
  preparedByUserId: string;
  preparedByName: string;
  preparedAt: string;
  submittedByUserId?: string;
  submittedByName?: string;
  submittedAt?: string;
  unitAdminApprovedByUserId?: string;
  unitAdminApprovedByName?: string;
  unitAdminApprovedAt?: string;
  reviewedByUserId?: string;
  reviewedByName?: string;
  reviewedAt?: string;
  rejectionReason?: string;
  challanId?: string;
  challanNo?: string;
  paymentTransactionId?: string;
  paymentIdempotencyKey?: string;
  paymentMode?: ChallanRecord['paymentMode'];
  receiptNo?: string;
  paidAt?: string;
  paidByUserId?: string;
  paidByName?: string;
  updatedAt?: string;
  history: Array<{
    at: string;
    actorId: string;
    actorName: string;
    action: string;
    note: string;
  }>;
}

export interface PtStatementRecord {
  id: string;
  unitId: string;
  unitName: string;
  projectName?: string;
  period: string;
  sourceFileName: string;
  employeeCount: number;
  totalWages?: number;
  totalPt: number;
  fileSha256: string;
  status: 'READY' | 'CHALLAN_CREATED' | 'PAID';
  challanId?: string;
  receiptNo?: string;
  uploadedBy: string;
  uploadedAt: string;
}

export interface PtStatementLineRecord {
  id: string;
  unitId: string;
  statementId: string;
  lineNumber: number;
  employeeName: string;
  ptAmount: number;
  status: 'UNPAID' | 'PENDING' | 'PAID';
  paymentId?: string;
  createdAt: string;
}

export interface PtEmployeePaymentRecord {
  id: string;
  unitId: string;
  statementId: string;
  amount: number;
  employeeCount: number;
  paymentMode: 'UPI' | 'CARD' | 'NET_BANKING';
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  idempotencyKey: string;
  transactionId: string;
  receiptNumber?: string;
  createdAt: string;
  confirmedAt?: string;
}

export interface PaymentException {
  id: string;
  challanNo: string;
  unitId: string;
  unitName: string;
  amount: number;
  gatewayRef: string;
  reason: string;
  source:
    | 'GRAS_FEED'
    | 'BANK_MIS'
    | 'GATEWAY_CALLBACK'
    | 'SIMULATED_GATEWAY'
    | 'SIMULATED_TREASURY';
  status: 'OPEN' | 'RESOLVED_MATCHED' | 'RESOLVED_REFUNDED';
  assignedToRole: 'ACCOUNTS_OFFICER';
  resolutionNote?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface DemandRecord {
  id: string;
  demandNo: string;
  unitId: string;
  unitName: string;
  jurisdictionId: string;
  period: string;
  type: 'LATE_FEE' | 'INTEREST' | 'PENALTY' | 'ASSESSMENT' | 'BEST_JUDGMENT';
  principalAmount: number;
  waivedAmount: number;
  paidAmount: number;
  balanceAmount: number;
  reason: string;
  dueDate: string;
  status: 'OPEN' | 'WAIVER_PENDING' | 'PARTIAL' | 'PAID' | 'STAYED' | 'CANCELLED';
  waiverRequest?: {
    requestedAmount: number;
    reason: string;
    requestedBy: string;
    requestedAt: string;
    requiredDesignation: 'PT_OFFICER' | 'GIDC_ADMIN_OFFICER';
    approvedBy?: string;
    approvedAt?: string;
    decision?: 'APPROVED' | 'REJECTED';
  };
  preparedBy: string;
  approvedBy?: string;
  createdAt: string;
}

export interface ScrutinyCase {
  id: string;
  caseNo: string;
  unitId: string;
  unitName: string;
  jurisdictionId: string;
  returnId?: string;
  period: string;
  riskReasons: string[];
  assignedOfficerId: string;
  assignedOfficerName: string;
  status:
    | 'FLAGGED'
    | 'NOTICE_ISSUED'
    | 'REPLY_SUBMITTED'
    | 'HEARING_SCHEDULED'
    | 'ORDER_PENDING_APPROVAL'
    | 'ORDER_PASSED'
    | 'RECTIFIED'
    | 'CLOSED';
  notice?: {
    noticeNo: string;
    templateCode: string;
    subject: string;
    body: string;
    issuedAt: string;
    replyDueDate: string;
    eSignRef: string;
  };
  replies: Array<{
    id: string;
    submittedBy: string;
    submittedAt: string;
    explanation: string;
    attachmentName?: string;
  }>;
  hearings: Array<{
    id: string;
    scheduledAt: string;
    mode: 'ONLINE' | 'IN_PERSON';
    proceedings?: string;
    recordedBy?: string;
  }>;
  assessmentOrder?: {
    orderNo: string;
    isBestJudgment: boolean;
    computedLiability: number;
    penaltyAmount: number;
    interestAmount: number;
    summary: string;
    preparedBy: string;
    preparedAt: string;
    approvedBy?: string;
    approvedAt?: string;
    rectificationNote?: string;
  };
  timeline: Array<{
    at: string;
    actor: string;
    action: string;
  }>;
  createdAt: string;
}

export interface RefundClaim {
  id: string;
  claimNo: string;
  unitId: string;
  unitName: string;
  jurisdictionId: string;
  period: string;
  excessAmount: number;
  mode: 'CASH_REFUND' | 'CARRY_FORWARD_CREDIT';
  reason: string;
  supportingDoc: string;
  requiredApprovalLevel: 'PT_OFFICER' | 'GIDC_ADMIN_OFFICER';
  status: 'SUBMITTED' | 'VERIFIED' | 'APPROVED' | 'PAYMENT_ADVICE_ISSUED' | 'CREDITED_TO_LEDGER' | 'REJECTED';
  preparedBy: string;
  verifiedBy?: string;
  approvedBy?: string;
  paymentAdviceNo?: string;
  paymentAdviceAt?: string;
  createdAt: string;
}

export interface AppealRecord {
  id: string;
  appealNo: string;
  unitId: string;
  unitName: string;
  orderNo: string;
  demandId?: string;
  disputedAmount: number;
  grounds: string;
  attachmentName: string;
  filedAt: string;
  assignedAuthorityId: string;
  hearingDate?: string;
  hearingNotes?: string;
  outcome?: 'ALLOWED' | 'PARTIAL_RELIEF' | 'STAY_GRANTED' | 'DISMISSED';
  revisedAmount?: number;
  orderSummary?: string;
  decidedBy?: string;
  decidedAt?: string;
  status: 'FILED' | 'HEARING_SCHEDULED' | 'DECIDED';
}

export interface DefaulterRecord {
  id: string;
  unitId: string;
  unitName: string;
  estateName: string;
  jurisdictionId: string;
  period: string;
  defaultType: 'NON_FILER' | 'NON_PAYER';
  estimatedDue: number;
  daysOverdue: number;
  ageingBucket: '0-30' | '31-60' | '61-90' | '90+';
  reminderStage: number;
  recoveryNoticeNo?: string;
  recoveryNoticeAt?: string;
  cancellationRecommended: boolean;
  status: 'OPEN' | 'REMINDER_SENT' | 'RECOVERY_NOTICE' | 'RESOLVED' | 'CANCELLED';
}

export interface VaultDocument {
  id: string;
  unitId: string;
  category: 'REGISTRATION' | 'RETURN' | 'CHALLAN' | 'NOTICE_ORDER' | 'EXEMPTION' | 'OTHER';
  title: string;
  fileName: string;
  mimeType: string;
  sizeKb: number;
  version: number;
  uploadedBy: string;
  uploadedAt: string;
  previousVersionId?: string;
}

export interface NotificationItem {
  id: string;
  unitId?: string;
  targetRole?: StakeholderRole;
  channel: 'IN_APP' | 'SMS' | 'EMAIL';
  titleEn: string;
  titleGu: string;
  bodyEn: string;
  bodyGu: string;
  deliveryStatus: 'DELIVERED' | 'SENT' | 'QUEUED';
  recordRef?: string;
  read: boolean;
  createdAt: string;
}

export interface TemplateConfig {
  id: string;
  code: string;
  category: 'NOTICE' | 'ORDER' | 'CERTIFICATE' | 'SMS' | 'EMAIL';
  name: string;
  subjectEn: string;
  subjectGu: string;
  bodyEn: string;
  bodyGu: string;
  updatedBy: string;
  updatedAt: string;
}

export interface WorkflowSlaConfig {
  id: string;
  workflowName: 'REGISTRATION' | 'SCRUTINY' | 'REFUND' | 'APPEAL' | 'RECOVERY';
  slaHours: number;
  escalationRole: StakeholderRole;
  makerCheckerRequired: boolean;
  autoApproveThresholdAmount?: number;
  updatedBy: string;
  updatedAt: string;
}

export interface HelpdeskTicket {
  id: string;
  ticketNo: string;
  createdByUserId: string;
  createdByName: string;
  unitId?: string;
  category: 'ACCESS_RECOVERY' | 'FILING_HELP' | 'PAYMENT_ISSUE' | 'DATA_CORRECTION' | 'OTHER';
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  subject: string;
  description: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  assignedAgentId?: string;
  resolutionNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogEntry {
  seq: number;
  id: string;
  timestamp: string;
  actorId: string;
  actorName: string;
  actorRole: StakeholderRole | 'PUBLIC';
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  source: string;
  prevHash: string;
  hash: string;
}

export interface UnitLedgerSummary {
  unitId: string;
  creditBalance: number;
}

export interface DatabaseState {
  users: UserAccount[];
  associateAuthorisations: AssociateAuthorisation[];
  officerDelegations: OfficerDelegation[];
  loginActivities: LoginActivity[];
  estates: EstateMaster[];
  jurisdictions: JurisdictionMaster[];
  units: UnitMaster[];
  unitLedgers: UnitLedgerSummary[];
  ruleVersions: RuleVersion[];
  registrations: RegistrationApplication[];
  certificates: CertificateRecord[];
  employees: EmployeeRecord[];
  monthlyPays: EmployeeMonthlyPay[];
  employeeBanks?: EmployeeBankProfile[];
  returns: PtReturnRecord[];
  hrPtSubmissions: HrPtSubmissionRecord[];
  ptStatements: PtStatementRecord[];
  ptStatementLines: PtStatementLineRecord[];
  ptEmployeePayments: PtEmployeePaymentRecord[];
  ptReceiptSequences: Record<string, number>;
  challans: ChallanRecord[];
  paymentExceptions: PaymentException[];
  demands: DemandRecord[];
  scrutinyCases: ScrutinyCase[];
  refundClaims: RefundClaim[];
  appeals: AppealRecord[];
  defaulters: DefaulterRecord[];
  vaultDocuments: VaultDocument[];
  notifications: NotificationItem[];
  templates: TemplateConfig[];
  workflows: WorkflowSlaConfig[];
  tickets: HelpdeskTicket[];
  auditLogs: AuditLogEntry[];
}
