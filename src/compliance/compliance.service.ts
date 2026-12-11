import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service.js';
import type { AuthenticatedContext } from '../common/auth.guard.js';
import { assertMakerChecker } from '../common/rbac.js';
import { StorageService } from '../common/storage.service.js';
import type {
  AppealRecord,
  DefaulterRecord,
  DemandRecord,
  NotificationItem,
  RefundClaim,
  ScrutinyCase,
} from '../common/types.js';
import { UnitLedgerPersistenceService } from '../database/unit-ledger-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import {
  WorkflowPersistenceService,
  type WorkflowEntityType,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';

@Injectable()
export class ComplianceService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @Optional() private readonly ledgerPersistence?: UnitLedgerPersistenceService,
    @Optional() private readonly workflowPersistence?: WorkflowPersistenceService,
    @Optional() private readonly masterPersistence?: GidcMasterPersistenceService,
  ) {
    assertProductionDependencies('ComplianceService', {
      ledgerPersistence,
      workflowPersistence,
      masterPersistence,
    });
  }

  private listWorkflow<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    fallback: T[],
  ): Promise<T[]> {
    return this.workflowPersistence
      ? this.workflowPersistence.list<T>(entityType)
      : Promise.resolve(fallback);
  }

  private async findWorkflow<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    id: string,
    fallback: T[],
  ): Promise<T | undefined> {
    if (this.workflowPersistence) {
      try {
        return await this.workflowPersistence.find<T>(entityType, id);
      } catch (error) {
        if (error instanceof NotFoundException) return undefined;
        throw error;
      }
    }
    return fallback.find((item) => item.id === id);
  }

  private async saveWorkflow<T extends WorkflowRecord>(
    entityType: WorkflowEntityType,
    record: T,
  ): Promise<void> {
    if (this.workflowPersistence) {
      await this.workflowPersistence.save(entityType, record);
    } else {
      this.storage.save();
    }
  }

  // --- S8: Scrutiny & Assessment ---
  async listScrutinyCases(auth: AuthenticatedContext): Promise<ScrutinyCase[]> {
    const list = await this.listWorkflow(
      'SCRUTINY_CASE',
      this.storage.db.scrutinyCases,
    );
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

  async issueNotice(
    auth: AuthenticatedContext,
    caseId: string,
    body: { templateCode: string; subject: string; bodyText: string; replyDueDate: string },
  ) {
    const [sc, cases] = await Promise.all([
      this.findWorkflow('SCRUTINY_CASE', caseId, this.storage.db.scrutinyCases),
      this.listWorkflow('SCRUTINY_CASE', this.storage.db.scrutinyCases),
    ]);
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    sc.status = 'NOTICE_ISSUED';
    sc.notice = {
      noticeNo: `NTC-2026-${String(cases.length + 100)}`,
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

    const notification: NotificationItem = {
      id: `NOT-${randomUUID()}`,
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
    };
    if (this.workflowPersistence) {
      await Promise.all([
        this.workflowPersistence.save('SCRUTINY_CASE', sc),
        this.workflowPersistence.insert('NOTIFICATION', notification),
      ]);
    } else {
      this.storage.db.notifications.unshift(notification);
      this.storage.save();
    }

    await this.audit.log({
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

  async submitReply(
    auth: AuthenticatedContext,
    caseId: string,
    body: { explanation: string; attachmentName?: string },
  ) {
    const sc = await this.findWorkflow(
      'SCRUTINY_CASE',
      caseId,
      this.storage.db.scrutinyCases,
    );
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    if (auth.effectiveRole === 'UNIT' && sc.unitId !== auth.user.unitId) {
      throw new ForbiddenException('Not permitted for this unit');
    }
    if (auth.effectiveRole === 'ASSOCIATE' && !auth.authorisedUnitIds.includes(sc.unitId)) {
      throw new ForbiddenException('Associate not authorised for this unit');
    }

    sc.replies.push({
      id: `RPL-${randomUUID()}`,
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
    await this.saveWorkflow('SCRUTINY_CASE', sc);

    await this.audit.log({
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

  async scheduleHearing(
    auth: AuthenticatedContext,
    caseId: string,
    body: { scheduledAt: string; mode: 'ONLINE' | 'IN_PERSON'; proceedings?: string },
  ) {
    const sc = await this.findWorkflow(
      'SCRUTINY_CASE',
      caseId,
      this.storage.db.scrutinyCases,
    );
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    sc.hearings.push({
      id: `HRG-${randomUUID()}`,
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
    await this.saveWorkflow('SCRUTINY_CASE', sc);

    return sc;
  }

  async prepareAssessmentOrder(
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
    const [sc, cases] = await Promise.all([
      this.findWorkflow('SCRUTINY_CASE', caseId, this.storage.db.scrutinyCases),
      this.listWorkflow('SCRUTINY_CASE', this.storage.db.scrutinyCases),
    ]);
    if (!sc) throw new NotFoundException('Scrutiny case not found');

    sc.assessmentOrder = {
      orderNo: `ORD-${body.isBestJudgment ? 'BJA' : 'ASM'}-2026-${String(
        cases.length + 50,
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
    await this.saveWorkflow('SCRUTINY_CASE', sc);

    await this.audit.log({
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

  async approveAssessmentOrder(auth: AuthenticatedContext, caseId: string) {
    const sc = await this.findWorkflow(
      'SCRUTINY_CASE',
      caseId,
      this.storage.db.scrutinyCases,
    );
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
      const demand: DemandRecord = {
        id: `DEM-ORD-${randomUUID()}`,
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
      };
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('DEMAND', demand);
      } else {
        this.storage.db.demands.unshift(demand);
      }
    }

    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Checker approved order ${sc.assessmentOrder.orderNo} (Demand ₹${totalDemand})`,
    });
    await this.saveWorkflow('SCRUTINY_CASE', sc);

    await this.audit.log({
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

  async rectifyOrder(
    auth: AuthenticatedContext,
    caseId: string,
    body: { revisedLiability: number; rectificationNote: string },
  ) {
    const sc = await this.findWorkflow(
      'SCRUTINY_CASE',
      caseId,
      this.storage.db.scrutinyCases,
    );
    if (!sc || !sc.assessmentOrder) {
      throw new NotFoundException('Assessment order not found');
    }

    sc.assessmentOrder.computedLiability = body.revisedLiability;
    sc.assessmentOrder.rectificationNote = body.rectificationNote;
    sc.status = 'RECTIFIED';

    const demands = await this.listWorkflow('DEMAND', this.storage.db.demands);
    const linkedDemand = demands.find(
      (d) => d.demandNo === sc.assessmentOrder!.orderNo,
    );
    if (linkedDemand) {
      const updatedTotal =
        body.revisedLiability + sc.assessmentOrder.penaltyAmount + sc.assessmentOrder.interestAmount;
      linkedDemand.principalAmount = updatedTotal;
      linkedDemand.balanceAmount = Math.max(0, updatedTotal - linkedDemand.paidAmount - linkedDemand.waivedAmount);
      await this.saveWorkflow('DEMAND', linkedDemand);
    }

    sc.timeline.push({
      at: new Date().toISOString(),
      actor: auth.user.fullName,
      action: `Rectified order ${sc.assessmentOrder.orderNo} to ₹${body.revisedLiability}: ${body.rectificationNote}`,
    });
    await this.saveWorkflow('SCRUTINY_CASE', sc);

    return sc;
  }

  // --- S9: Refund Claims & Appeals ---
  async listRefundClaims(auth: AuthenticatedContext): Promise<RefundClaim[]> {
    const list = await this.listWorkflow(
      'REFUND_CLAIM',
      this.storage.db.refundClaims,
    );
    if (auth.effectiveRole === 'UNIT') return list.filter((r) => r.unitId === auth.user.unitId);
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((r) => auth.authorisedUnitIds.includes(r.unitId));
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((r) => r.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  async submitRefundClaim(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      period: string;
      excessAmount: number;
      mode: RefundClaim['mode'];
      reason: string;
      supportingDoc: string;
    },
  ): Promise<RefundClaim> {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');
    if (body.excessAmount <= 0) throw new BadRequestException('Excess amount must be positive');

    const claim: RefundClaim = {
      id: `RFD-${randomUUID()}`,
      claimNo: `RF-2026-${String((await this.listWorkflow('REFUND_CLAIM', this.storage.db.refundClaims)).length + 101).padStart(4, '0')}`,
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
    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('REFUND_CLAIM', claim);
    } else {
      this.storage.db.refundClaims.unshift(claim);
      this.storage.save();
    }

    await this.audit.log({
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

  async processRefundClaim(
    auth: AuthenticatedContext,
    id: string,
    body: { action: 'VERIFY' | 'APPROVE' | 'ISSUE_PAYMENT_ADVICE' | 'REJECT' },
  ) {
    const claim = await this.findWorkflow(
      'REFUND_CLAIM',
      id,
      this.storage.db.refundClaims,
    );
    if (!claim) throw new NotFoundException('Refund claim not found');
    if (
      body.action === 'APPROVE' &&
      claim.status === 'CREDITED_TO_LEDGER'
    ) {
      throw new BadRequestException(
        'Refund claim credit has already been posted to the unit ledger.',
      );
    }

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
        if (this.ledgerPersistence) {
          await this.ledgerPersistence.postEntry({
            unitId: claim.unitId,
            amount: claim.excessAmount,
            entryType: 'CREDIT',
            referenceType: 'REFUND_CLAIM',
            referenceId: claim.id,
            description: `Carry-forward credit for refund claim ${claim.claimNo}`,
            createdBy: auth.user.id,
          });
        } else {
          const ledger = this.storage.db.unitLedgers.find(
            (item) => item.unitId === claim.unitId,
          );
          if (ledger) {
            ledger.creditBalance += claim.excessAmount;
          } else {
            this.storage.db.unitLedgers.push({
              unitId: claim.unitId,
              creditBalance: claim.excessAmount,
            });
          }
        }
        claim.status = 'CREDITED_TO_LEDGER';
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

    await this.saveWorkflow('REFUND_CLAIM', claim);

    await this.audit.log({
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

  async listAppeals(auth: AuthenticatedContext): Promise<AppealRecord[]> {
    const list = await this.listWorkflow('APPEAL', this.storage.db.appeals);
    if (auth.effectiveRole === 'UNIT') return list.filter((a) => a.unitId === auth.user.unitId);
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((a) => auth.authorisedUnitIds.includes(a.unitId));
    }
    return list;
  }

  async fileAppeal(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      orderNo: string;
      demandId?: string;
      disputedAmount: number;
      grounds: string;
      attachmentName: string;
    },
  ): Promise<AppealRecord> {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const appeal: AppealRecord = {
      id: `APL-${randomUUID()}`,
      appealNo: `APL-2026-${String((await this.listWorkflow('APPEAL', this.storage.db.appeals)).length + 10).padStart(3, '0')}`,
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
    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('APPEAL', appeal);
    } else {
      this.storage.db.appeals.unshift(appeal);
      this.storage.save();
    }

    await this.audit.log({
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
  async decideAppeal(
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
    const appeal = await this.findWorkflow(
      'APPEAL',
      id,
      this.storage.db.appeals,
    );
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
      const demands = await this.listWorkflow('DEMAND', this.storage.db.demands);
      const demand = demands.find(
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
        await this.saveWorkflow('DEMAND', demand);
      }
    }

    await this.saveWorkflow('APPEAL', appeal);

    await this.audit.log({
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
  async listDefaulters(auth: AuthenticatedContext): Promise<DefaulterRecord[]> {
    const list = await this.listWorkflow('DEFAULTER', this.storage.db.defaulters);
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((d) => d.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  async actionDefaulter(
    auth: AuthenticatedContext,
    id: string,
    body: { action: 'SEND_REMINDER' | 'ISSUE_RECOVERY_NOTICE' | 'RECOMMEND_CANCELLATION' },
  ) {
    const def = await this.findWorkflow(
      'DEFAULTER',
      id,
      this.storage.db.defaulters,
    );
    if (!def) throw new NotFoundException('Defaulter record not found');

    if (body.action === 'SEND_REMINDER') {
      def.reminderStage += 1;
      def.status = 'REMINDER_SENT';
      const notification: NotificationItem = {
        id: `NOT-DEF-${randomUUID()}`,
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
      };
      if (this.workflowPersistence) {
        await this.workflowPersistence.insert('NOTIFICATION', notification);
      } else {
        this.storage.db.notifications.unshift(notification);
      }
    } else if (body.action === 'ISSUE_RECOVERY_NOTICE') {
      def.recoveryNoticeNo = `REC-2026-${String(Date.now()).slice(-4)}`;
      def.recoveryNoticeAt = new Date().toISOString();
      def.status = 'RECOVERY_NOTICE';
    } else {
      def.cancellationRecommended = true;
      def.status = 'CANCELLED';
      const unit = this.masterPersistence
        ? await this.masterPersistence.findUnit(def.unitId).catch((error: unknown) => {
            if (error instanceof NotFoundException) return undefined;
            throw error;
          })
        : this.storage.db.units.find((u) => u.id === def.unitId);
      if (unit) {
        unit.status = 'CANCELLED';
        if (this.masterPersistence) await this.masterPersistence.saveUnit(unit);
      }
    }

    await this.saveWorkflow('DEFAULTER', def);

    await this.audit.log({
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
