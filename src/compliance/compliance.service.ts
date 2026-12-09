import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { assertMakerChecker } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type { AppealRecord, RefundClaim, ScrutinyCase } from '../common/types.js';

@Injectable()
export class ComplianceService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  // --- S8: Scrutiny & Assessment ---
  listScrutinyCases(auth: AuthenticatedContext): ScrutinyCase[] {
    const list = this.storage.db.scrutinyCases;
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((c) => c.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((c) => auth.authorisedUnitIds.includes(c.unitId));
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((c) => c.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  issueNotice(
    auth: AuthenticatedContext,
    caseId: string,
    body: { templateCode: string; subject: string; bodyText: string; replyDueDate: string },
  ) {
    const sc = this.storage.db.scrutinyCases.find((c) => c.id === caseId);
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    sc.status = 'NOTICE_ISSUED';
    sc.notice = {
      noticeNo: `NTC-2026-${String(this.storage.db.scrutinyCases.length + 100)}`,
      templateCode: body.templateCode,
      subject: body.subject,
      body: body.bodyText,
      issuedAt: new Date().toISOString(),
      replyDueDate: body.replyDueDate,
      eSignRef: `ESIGN-${auth.user.id}-${Date.now()}`,
    };
    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Issued notice ${sc.notice.noticeNo} (reply due ${body.replyDueDate})`,
    });

    this.storage.db.notifications.unshift({
      id: `NOT-${Date.now()}`,
      unitId: sc.unitId,
      targetRole: 'UNIT',
      channel: 'SMS',
      titleEn: `Scrutiny Notice ${sc.notice.noticeNo} Issued`,
      titleGu: `ચકાસણી નોટિસ ${sc.notice.noticeNo} જારી કરવામાં આવી છે`,
      bodyEn: `${body.subject}. Reply due by ${body.replyDueDate}.`,
      bodyGu: `${body.subject}. ${body.replyDueDate} સુધીમાં જવાબ આપો.`,
      deliveryStatus: 'DELIVERED',
      read: false,
      createdAt: new Date().toISOString(),
    });

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'SCRUTINY_NOTICE_ISSUED',
      entityType: 'ScrutinyCase',
      entityId: sc.caseNo,
      summary: `Issued e-signed notice ${sc.notice.noticeNo} for ${sc.unitName}`,
      source: 'AADHAAR_ESIGN',
    });

    return sc;
  }

  submitReply(
    auth: AuthenticatedContext,
    caseId: string,
    body: { explanation: string; attachmentName?: string },
  ) {
    const sc = this.storage.db.scrutinyCases.find((c) => c.id === caseId);
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    if (auth.effectiveRole === 'UNIT' && sc.unitId !== auth.user.unitId) {
      throw new ForbiddenException('Not permitted for this unit');
    }
    if (auth.effectiveRole === 'ASSOCIATE' && !auth.authorisedUnitIds.includes(sc.unitId)) {
      throw new ForbiddenException('Associate not authorised for this unit');
    }

    sc.replies.push({
      id: `RPL-${Date.now()}`,
      submittedBy: auth.user.fullName,
      submittedAt: new Date().toISOString(),
      explanation: body.explanation,
      attachmentName: body.attachmentName,
    });
    sc.status = 'REPLY_SUBMITTED';
    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: 'Submitted unit reply with supporting documents',
    });
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'SCRUTINY_REPLY_SUBMITTED',
      entityType: 'ScrutinyCase',
      entityId: sc.caseNo,
      summary: `Unit reply submitted on ${sc.caseNo}`,
    });

    return sc;
  }

  scheduleHearing(
    auth: AuthenticatedContext,
    caseId: string,
    body: { scheduledAt: string; mode: 'ONLINE' | 'IN_PERSON'; proceedings?: string },
  ) {
    const sc = this.storage.db.scrutinyCases.find((c) => c.id === caseId);
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    sc.hearings.push({
      id: `HRG-${Date.now()}`,
      scheduledAt: body.scheduledAt,
      mode: body.mode,
      proceedings: body.proceedings,
      recordedBy: body.proceedings ? auth.user.fullName : undefined,
    });
    sc.status = 'HEARING_SCHEDULED';
    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Scheduled ${body.mode} hearing for ${body.scheduledAt}`,
    });
    this.storage.save();

    return sc;
  }

  prepareAssessmentOrder(
    auth: AuthenticatedContext,
    caseId: string,
    body: {
      isBestJudgment: boolean;
      computedLiability: number;
      penaltyAmount: number;
      interestAmount: number;
      summary: string;
    },
  ) {
    const sc = this.storage.db.scrutinyCases.find((c) => c.id === caseId);
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    sc.assessmentOrder = {
      orderNo: `ORD-${body.isBestJudgment ? 'BJA' : 'ASM'}-2026-${String(
        this.storage.db.scrutinyCases.length + 50,
      )}`,
      isBestJudgment: body.isBestJudgment,
      computedLiability: body.computedLiability,
      penaltyAmount: body.penaltyAmount,
      interestAmount: body.interestAmount,
      summary: body.summary,
      preparedBy: auth.user.id,
      preparedAt: new Date().toISOString(),
    };
    sc.status = 'ORDER_PENDING_APPROVAL';
    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Prepared ${body.isBestJudgment ? 'Best-Judgment ' : ''}Assessment Order ${
        sc.assessmentOrder.orderNo
      } (pending checker approval)`,
    });
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'ASSESSMENT_ORDER_PREPARED',
      entityType: 'ScrutinyCase',
      entityId: sc.assessmentOrder.orderNo,
      summary: `Prepared order ${sc.assessmentOrder.orderNo} for ${sc.unitName}`,
    });

    return sc;
  }

  approveAssessmentOrder(auth: AuthenticatedContext, caseId: string) {
    const sc = this.storage.db.scrutinyCases.find((c) => c.id === caseId);
    if (!sc || !sc.assessmentOrder) {
      throw new NotFoundException('Prepared assessment order not found');
    }

    try {
      assertMakerChecker(
        sc.assessmentOrder.preparedBy,
        auth.user.id,
        `Assessment Order ${sc.assessmentOrder.orderNo}`,
      );
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Maker-checker violation');
    }

    sc.assessmentOrder.approvedBy = auth.user.id;
    sc.assessmentOrder.approvedAt = new Date().toISOString();
    sc.status = 'ORDER_PASSED';

    const totalDemand =
      sc.assessmentOrder.computedLiability +
      sc.assessmentOrder.penaltyAmount +
      sc.assessmentOrder.interestAmount;

    if (totalDemand > 0) {
      this.storage.db.demands.unshift({
        id: `DEM-ORD-${Date.now()}`,
        demandNo: sc.assessmentOrder.orderNo,
        unitId: sc.unitId,
        unitName: sc.unitName,
        jurisdictionId: sc.jurisdictionId,
        period: sc.period,
        type: sc.assessmentOrder.isBestJudgment ? 'BEST_JUDGMENT' : 'ASSESSMENT',
        principalAmount: totalDemand,
        waivedAmount: 0,
        paidAmount: 0,
        balanceAmount: totalDemand,
        reason: sc.assessmentOrder.summary,
        dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        status: 'OPEN',
        preparedBy: sc.assessmentOrder.preparedBy,
        approvedBy: auth.user.id,
        createdAt: new Date().toISOString(),
      });
    }

    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Checker approved order ${sc.assessmentOrder.orderNo} (Demand ₹${totalDemand})`,
    });
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'ASSESSMENT_ORDER_APPROVED',
      entityType: 'ScrutinyCase',
      entityId: sc.assessmentOrder.orderNo,
      summary: `Approved assessment order ${sc.assessmentOrder.orderNo} (₹${totalDemand})`,
    });

    return sc;
  }

  rectifyOrder(
    auth: AuthenticatedContext,
    caseId: string,
    body: { revisedLiability: number; rectificationNote: string },
  ) {
    const sc = this.storage.db.scrutinyCases.find((c) => c.id === caseId);
    if (!sc || !sc.assessmentOrder) {
      throw new NotFoundException('Assessment order not found');
    }

    sc.assessmentOrder.computedLiability = body.revisedLiability;
    sc.assessmentOrder.rectificationNote = body.rectificationNote;
    sc.status = 'RECTIFIED';

    const linkedDemand = this.storage.db.demands.find(
      (d) => d.demandNo === sc.assessmentOrder!.orderNo,
    );
    if (linkedDemand) {
      const updatedTotal =
        body.revisedLiability + sc.assessmentOrder.penaltyAmount + sc.assessmentOrder.interestAmount;
      linkedDemand.principalAmount = updatedTotal;
      linkedDemand.balanceAmount = Math.max(0, updatedTotal - linkedDemand.paidAmount - linkedDemand.waivedAmount);
    }

    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Rectified order ${sc.assessmentOrder.orderNo} to ₹${body.revisedLiability}: ${body.rectificationNote}`,
    });
    this.storage.save();

    return sc;
  }

  // --- S9: Refund Claims & Appeals ---
  listRefundClaims(auth: AuthenticatedContext): RefundClaim[] {
    const list = this.storage.db.refundClaims;
    if (auth.effectiveRole === 'UNIT') return list.filter((r) => r.unitId === auth.user.unitId);
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((r) => auth.authorisedUnitIds.includes(r.unitId));
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((r) => r.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  submitRefundClaim(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      period: string;
      excessAmount: number;
      mode: RefundClaim['mode'];
      reason: string;
      supportingDoc: string;
    },
  ): RefundClaim {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    const unit = this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');
    if (body.excessAmount <= 0) throw new BadRequestException('Excess amount must be positive');

    const claim: RefundClaim = {
      id: `RFD-${Date.now()}`,
      claimNo: `RF-2026-${String(this.storage.db.refundClaims.length + 101).padStart(4, '0')}`,
      unitId: unit.id,
      unitName: unit.name,
      jurisdictionId: unit.jurisdictionId,
      period: body.period,
      excessAmount: body.excessAmount,
      mode: body.mode,
      reason: body.reason,
      supportingDoc: body.supportingDoc,
      requiredApprovalLevel: body.excessAmount > 5000 ? 'GIDC_ADMIN_OFFICER' : 'PT_OFFICER',
      status: 'SUBMITTED',
      preparedBy: auth.user.id,
      createdAt: new Date().toISOString(),
    };
    this.storage.db.refundClaims.unshift(claim);
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'REFUND_CLAIM_SUBMITTED',
      entityType: 'RefundClaim',
      entityId: claim.claimNo,
      summary: `Submitted ${claim.mode} claim ${claim.claimNo} for ₹${claim.excessAmount}`,
    });

    return claim;
  }

  processRefundClaim(
    auth: AuthenticatedContext,
    id: string,
    body: { action: 'VERIFY' | 'APPROVE' | 'ISSUE_PAYMENT_ADVICE' | 'REJECT' },
  ) {
    const claim = this.storage.db.refundClaims.find((r) => r.id === id);
    if (!claim) throw new NotFoundException('Refund claim not found');

    if (body.action === 'VERIFY') {
      claim.verifiedBy = auth.user.id;
      claim.status = 'VERIFIED';
    } else if (body.action === 'REJECT') {
      claim.status = 'REJECTED';
      claim.approvedBy = auth.user.id;
    } else if (body.action === 'APPROVE') {
      try {
        assertMakerChecker(claim.preparedBy, auth.user.id, `Refund ${claim.claimNo}`);
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : 'Maker-checker violation');
      }
      if (claim.excessAmount > 5000 && auth.effectiveRole === 'PT_OFFICER') {
        throw new ForbiddenException(
          'Refund claims above ₹5,000 require GIDC Admin Officer approval per designation matrix',
        );
      }
      claim.approvedBy = auth.user.id;
      if (claim.mode === 'CARRY_FORWARD_CREDIT') {
        claim.status = 'CREDITED_TO_LEDGER';
        const ledger = this.storage.db.unitLedgers.find((l) => l.unitId === claim.unitId);
        if (ledger) {
          ledger.creditBalance += claim.excessAmount;
        } else {
          this.storage.db.unitLedgers.push({ unitId: claim.unitId, creditBalance: claim.excessAmount });
        }
      } else {
        claim.status = 'APPROVED';
      }
    } else if (body.action === 'ISSUE_PAYMENT_ADVICE') {
      if (auth.effectiveRole !== 'ACCOUNTS_OFFICER') {
        throw new ForbiddenException('Only Accounts Officer may issue Refund Payment Advice');
      }
      if (claim.status !== 'APPROVED') {
        throw new BadRequestException('Claim must be APPROVED before issuing payment advice');
      }
      claim.status = 'PAYMENT_ADVICE_ISSUED';
      claim.paymentAdviceNo = `RPA-2026-${String(Date.now()).slice(-5)}`;
      claim.paymentAdviceAt = new Date().toISOString();
    }

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `REFUND_${body.action}`,
      entityType: 'RefundClaim',
      entityId: claim.claimNo,
      summary: `${body.action} on refund claim ${claim.claimNo} (₹${claim.excessAmount})`,
    });

    return claim;
  }

  listAppeals(auth: AuthenticatedContext): AppealRecord[] {
    const list = this.storage.db.appeals;
    if (auth.effectiveRole === 'UNIT') return list.filter((a) => a.unitId === auth.user.unitId);
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((a) => auth.authorisedUnitIds.includes(a.unitId));
    }
    return list;
  }

  fileAppeal(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      orderNo: string;
      demandId?: string;
      disputedAmount: number;
      grounds: string;
      attachmentName: string;
    },
  ): AppealRecord {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    const unit = this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const appeal: AppealRecord = {
      id: `APL-${Date.now()}`,
      appealNo: `APL-2026-${String(this.storage.db.appeals.length + 10).padStart(3, '0')}`,
      unitId: unit.id,
      unitName: unit.name,
      orderNo: body.orderNo,
      demandId: body.demandId,
      disputedAmount: body.disputedAmount,
      grounds: body.grounds,
      attachmentName: body.attachmentName,
      filedAt: new Date().toISOString(),
      assignedAuthorityId: 'usr-appellate-1',
      status: 'FILED',
    };
    this.storage.db.appeals.unshift(appeal);
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'APPEAL_FILED',
      entityType: 'AppealRecord',
      entityId: appeal.appealNo,
      summary: `Filed appeal ${appeal.appealNo} against order ${appeal.orderNo} (₹${appeal.disputedAmount})`,
    });

    return appeal;
  }

  /**
   * AP-02 & AP-03: Appellate Authority schedules hearing and passes order that updates demand & ledger automatically
   */
  decideAppeal(
    auth: AuthenticatedContext,
    id: string,
    body: {
      action: 'SCHEDULE_HEARING' | 'PASS_ORDER';
      hearingDate?: string;
      hearingNotes?: string;
      outcome?: AppealRecord['outcome'];
      revisedAmount?: number;
      orderSummary?: string;
    },
  ) {
    const appeal = this.storage.db.appeals.find((a) => a.id === id);
    if (!appeal) throw new NotFoundException('Appeal not found');

    if (body.action === 'SCHEDULE_HEARING') {
      appeal.hearingDate = body.hearingDate;
      appeal.hearingNotes = body.hearingNotes;
      appeal.status = 'HEARING_SCHEDULED';
    } else {
      appeal.outcome = body.outcome;
      appeal.revisedAmount = body.revisedAmount ?? appeal.disputedAmount;
      appeal.orderSummary = body.orderSummary;
      appeal.decidedBy = auth.user.id;
      appeal.decidedAt = new Date().toISOString();
      appeal.status = 'DECIDED';

      // AP-03: Auto-update demand & ledger
      const demand = this.storage.db.demands.find(
        (d) => d.id === appeal.demandId || d.demandNo === appeal.orderNo,
      );
      if (demand) {
        if (body.outcome === 'ALLOWED') {
          demand.balanceAmount = 0;
          demand.status = 'CANCELLED';
        } else if (body.outcome === 'STAY_GRANTED') {
          demand.status = 'STAYED';
        } else if (body.outcome === 'PARTIAL_RELIEF') {
          const reduced = Math.max(0, body.revisedAmount ?? Math.round(demand.principalAmount / 2));
          demand.waivedAmount += Math.max(0, demand.balanceAmount - reduced);
          demand.balanceAmount = reduced;
          demand.status = reduced === 0 ? 'PAID' : 'PARTIAL';
        }
      }
    }

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: body.action === 'SCHEDULE_HEARING' ? 'APPEAL_HEARING_SCHEDULED' : 'APPEAL_DECIDED',
      entityType: 'AppealRecord',
      entityId: appeal.appealNo,
      summary: `${body.action} on ${appeal.appealNo} (${body.outcome ?? body.hearingDate})`,
    });

    return appeal;
  }

  // --- S10: Defaulters & Recovery ---
  listDefaulters(auth: AuthenticatedContext) {
    const list = this.storage.db.defaulters;
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((d) => d.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  actionDefaulter(
    auth: AuthenticatedContext,
    id: string,
    body: { action: 'SEND_REMINDER' | 'ISSUE_RECOVERY_NOTICE' | 'RECOMMEND_CANCELLATION' },
  ) {
    const def = this.storage.db.defaulters.find((d) => d.id === id);
    if (!def) throw new NotFoundException('Defaulter record not found');

    if (body.action === 'SEND_REMINDER') {
      def.reminderStage += 1;
      def.status = 'REMINDER_SENT';
      this.storage.db.notifications.unshift({
        id: `NOT-DEF-${Date.now()}`,
        unitId: def.unitId,
        targetRole: 'UNIT',
        channel: 'SMS',
        titleEn: `Reminder Stage ${def.reminderStage}: Overdue PT Period ${def.period}`,
        titleGu: `રિમાઇન્ડર તબક્કો ${def.reminderStage}: બાકી વ્યવસાય વેરો (${def.period})`,
        bodyEn: `Estimated due ₹${def.estimatedDue} (${def.daysOverdue} days overdue).`,
        bodyGu: `અંદાજિત બાકી ₹${def.estimatedDue} (${def.daysOverdue} દિવસ વિલંબ).`,
        deliveryStatus: 'DELIVERED',
        read: false,
        createdAt: new Date().toISOString(),
      });
    } else if (body.action === 'ISSUE_RECOVERY_NOTICE') {
      def.recoveryNoticeNo = `REC-2026-${String(Date.now()).slice(-4)}`;
      def.recoveryNoticeAt = new Date().toISOString();
      def.status = 'RECOVERY_NOTICE';
    } else {
      def.cancellationRecommended = true;
      def.status = 'CANCELLED';
      const unit = this.storage.db.units.find((u) => u.id === def.unitId);
      if (unit) unit.status = 'CANCELLED';
    }

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `DEFAULTER_${body.action}`,
      entityType: 'DefaulterRecord',
      entityId: def.id,
      summary: `${body.action} for ${def.unitName} (${def.period}, ₹${def.estimatedDue})`,
    });

    return def;
  }
}
