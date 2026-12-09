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
import type { ChallanRecord, DemandRecord } from '../common/types.js';

@Injectable()
export class PaymentsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  listChallans(auth: AuthenticatedContext): ChallanRecord[] {
    const list = this.storage.db.challans;
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((c) => c.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((c) => auth.authorisedUnitIds.includes(c.unitId));
    }
    return list;
  }

  listExceptions() {
    return this.storage.db.paymentExceptions;
  }

  listDemands(auth: AuthenticatedContext): DemandRecord[] {
    const list = this.storage.db.demands;
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((d) => d.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((d) => auth.authorisedUnitIds.includes(d.unitId));
    }
    if (auth.effectiveRole === 'PT_OFFICER') {
      return list.filter((d) => d.jurisdictionId === auth.user.jurisdictionId);
    }
    return list;
  }

  generateChallan(
    auth: AuthenticatedContext,
    body: {
      unitId?: string;
      period: string;
      taxAmount: number;
      lateFee?: number;
      interest?: number;
      penalty?: number;
      demandId?: string;
    },
  ): ChallanRecord {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    const unit = this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const totalAmount =
      Math.max(0, body.taxAmount) +
      Math.max(0, body.lateFee ?? 0) +
      Math.max(0, body.interest ?? 0) +
      Math.max(0, body.penalty ?? 0);

    if (totalAmount <= 0) {
      throw new BadRequestException('Challan amount must be greater than zero');
    }

    const challanNo = `CHL-${body.period.replace('-', '')}-${String(
      this.storage.db.challans.length + 201,
    ).padStart(4, '0')}`;

    const challan: ChallanRecord = {
      id: `CHL-${Date.now()}`,
      challanNo,
      unitId: unit.id,
      unitName: unit.name,
      period: body.period,
      challanHeadCode: '0028-00-107-01',
      taxAmount: body.taxAmount,
      lateFee: body.lateFee ?? 0,
      interest: body.interest ?? 0,
      penalty: body.penalty ?? 0,
      creditAdjusted: 0,
      totalAmount,
      validUntil: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      status: 'CREATED',
      reconciled: false,
      createdBy: auth.user.id,
      createdAt: new Date().toISOString(),
    };

    this.storage.db.challans.unshift(challan);
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CHALLAN_GENERATED',
      entityType: 'Challan',
      entityId: challan.challanNo,
      summary: `Generated challan ${challan.challanNo} for ₹${challan.totalAmount}`,
    });

    return challan;
  }

  /**
   * PY-02, PY-04, PY-07: Online payment with double-posting guard, failed/pending simulation & QR receipt
   */
  payChallan(
    auth: AuthenticatedContext,
    id: string,
    body: {
      paymentMode: NonNullable<ChallanRecord['paymentMode']>;
      simulateOutcome?: 'SUCCESS' | 'PENDING' | 'FAILED';
    },
  ) {
    const challan = this.storage.db.challans.find((c) => c.id === id);
    if (!challan) throw new NotFoundException('Challan not found');

    if (auth.effectiveRole === 'UNIT' && challan.unitId !== auth.user.unitId) {
      throw new ForbiddenException('Not permitted for this unit');
    }

    // PY-04: Prevent double posting
    if (challan.status === 'PAID') {
      throw new BadRequestException(
        `Challan ${challan.challanNo} is already PAID (Receipt ${challan.receiptNo}). Double payment prevented.`,
      );
    }

    const outcome = body.simulateOutcome ?? 'SUCCESS';
    const gatewayRef = `GRAS-GJ-${Math.floor(10000000 + Math.random() * 89999999)}`;
    challan.paymentMode = body.paymentMode;
    challan.gatewayRef = gatewayRef;

    if (outcome === 'FAILED') {
      challan.status = 'FAILED';
      this.storage.db.paymentExceptions.unshift({
        id: `EXC-${Date.now()}`,
        challanNo: challan.challanNo,
        unitId: challan.unitId,
        unitName: challan.unitName,
        amount: challan.totalAmount,
        gatewayRef,
        reason: 'Gateway payment failed / timed out during debit confirmation',
        source: 'GATEWAY_CALLBACK',
        status: 'OPEN',
        assignedToRole: 'ACCOUNTS_OFFICER',
        createdAt: new Date().toISOString(),
      });
      this.storage.save();
      return { challan, status: 'FAILED', message: 'Payment failed and logged for retry / accounts check' };
    }

    if (outcome === 'PENDING') {
      challan.status = 'PENDING_BANK';
      this.storage.db.paymentExceptions.unshift({
        id: `EXC-${Date.now()}`,
        challanNo: challan.challanNo,
        unitId: challan.unitId,
        unitName: challan.unitName,
        amount: challan.totalAmount,
        gatewayRef,
        reason: 'Bank scroll pending CIN confirmation',
        source: 'GRAS_FEED',
        status: 'OPEN',
        assignedToRole: 'ACCOUNTS_OFFICER',
        createdAt: new Date().toISOString(),
      });
      this.storage.save();
      return { challan, status: 'PENDING_BANK', message: 'Awaiting bank treasury scroll confirmation' };
    }

    return this.markChallanPaid(challan, auth, gatewayRef);
  }

  private markChallanPaid(challan: ChallanRecord, auth: AuthenticatedContext, gatewayRef: string) {
    const paidAt = new Date().toISOString();
    const receiptNo = `RCPT-${challan.period.replace('-', '')}-${String(
      this.storage.db.certificates.length + 300,
    )}`;
    const qrToken = `QR-${receiptNo}`;

    challan.status = 'PAID';
    challan.gatewayRef = gatewayRef;
    challan.receiptNo = receiptNo;
    challan.qrToken = qrToken;
    challan.paidAt = paidAt;

    // Update linked return
    if (challan.returnId) {
      const ret = this.storage.db.returns.find((r) => r.id === challan.returnId);
      if (ret && ret.status === 'FILED_UNPAID') {
        ret.status = 'FILED_PAID';
      }
    }

    // Update open demands for period if penalty/demand challan
    if (challan.penalty > 0) {
      for (const d of this.storage.db.demands) {
        if (d.unitId === challan.unitId && d.period === challan.period && d.balanceAmount > 0) {
          const applied = Math.min(d.balanceAmount, challan.penalty);
          d.paidAmount += applied;
          d.balanceAmount -= applied;
          d.status = d.balanceAmount === 0 ? 'PAID' : 'PARTIAL';
        }
      }
    }

    // Resolve non-payer defaulter records
    for (const def of this.storage.db.defaulters) {
      if (def.unitId === challan.unitId && def.period === challan.period) {
        def.status = 'RESOLVED';
      }
    }

    // Issue QR Receipt
    this.storage.db.certificates.unshift({
      id: `CERT-RCPT-${Date.now()}`,
      certificateNo: receiptNo,
      type: 'RECEIPT',
      unitId: challan.unitId,
      unitName: challan.unitName,
      applicationOrRefNo: challan.challanNo,
      issuedAt: paidAt,
      status: 'VALID',
      qrToken,
      payloadSummary: `PT Payment Receipt | ₹${challan.totalAmount} | Ref ${gatewayRef}`,
    });

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CHALLAN_PAID',
      entityType: 'Challan',
      entityId: challan.challanNo,
      summary: `Paid challan ${challan.challanNo} (₹${challan.totalAmount}), issued receipt ${receiptNo}`,
      source: challan.paymentMode ?? 'GRAS_TREASURY',
    });

    return { challan, status: 'PAID', receiptNo };
  }

  /**
   * PY-05: Automated daily reconciliation & PY-06 Accounts Officer exception resolution
   */
  runAutoReconciliation(auth: AuthenticatedContext) {
    let reconciledCount = 0;
    for (const c of this.storage.db.challans) {
      if (c.status === 'PAID' && !c.reconciled) {
        c.reconciled = true;
        c.reconciledAt = new Date().toISOString();
        c.reconciledBy = auth.user.id;
        reconciledCount += 1;

        if (c.returnId) {
          const ret = this.storage.db.returns.find((r) => r.id === c.returnId);
          if (ret && ret.status === 'FILED_PAID') {
            ret.status = 'CLOSED';
          }
        }
      }
    }
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'CHALLANS_AUTO_RECONCILED',
      entityType: 'Challan',
      entityId: 'BATCH',
      summary: `Reconciled ${reconciledCount} paid challan(s) against treasury GRAS scroll`,
    });

    return { reconciledCount };
  }

  resolveException(
    auth: AuthenticatedContext,
    exceptionId: string,
    body: { action: 'MATCH_AND_MARK_PAID' | 'REFUND_DUPLICATE'; note: string },
  ) {
    const exc = this.storage.db.paymentExceptions.find((e) => e.id === exceptionId);
    if (!exc) throw new NotFoundException('Payment exception not found');

    exc.resolutionNote = body.note;
    exc.resolvedAt = new Date().toISOString();

    if (body.action === 'MATCH_AND_MARK_PAID') {
      exc.status = 'RESOLVED_MATCHED';
      const challan = this.storage.db.challans.find((c) => c.challanNo === exc.challanNo);
      if (challan && challan.status !== 'PAID') {
        challan.reconciled = true;
        challan.reconciledAt = exc.resolvedAt;
        challan.reconciledBy = auth.user.id;
        this.markChallanPaid(challan, auth, exc.gatewayRef);
      }
    } else {
      exc.status = 'RESOLVED_REFUNDED';
    }

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'PAYMENT_EXCEPTION_RESOLVED',
      entityType: 'PaymentException',
      entityId: exc.id,
      summary: `Resolved exception ${exc.id} (${exc.challanNo}): ${body.action}`,
    });

    return exc;
  }

  /**
   * LF-03, LF-04, LF-05: Penalty demand & waiver approval
   */
  raisePenaltyDemand(
    auth: AuthenticatedContext,
    body: { unitId: string; period: string; amount: number; reason: string; dueDate: string },
  ): DemandRecord {
    const unit = this.storage.db.units.find((u) => u.id === body.unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const demand: DemandRecord = {
      id: `DEM-${Date.now()}`,
      demandNo: `DEM-2026-${String(this.storage.db.demands.length + 301).padStart(4, '0')}`,
      unitId: unit.id,
      unitName: unit.name,
      jurisdictionId: unit.jurisdictionId,
      period: body.period,
      type: 'PENALTY',
      principalAmount: body.amount,
      waivedAmount: 0,
      paidAmount: 0,
      balanceAmount: body.amount,
      reason: body.reason,
      dueDate: body.dueDate,
      status: 'OPEN',
      preparedBy: auth.user.id,
      createdAt: new Date().toISOString(),
    };

    this.storage.db.demands.unshift(demand);
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'PENALTY_DEMAND_RAISED',
      entityType: 'Demand',
      entityId: demand.demandNo,
      summary: `Raised penalty demand ${demand.demandNo} (₹${demand.principalAmount}) on ${unit.gidcUnitId}`,
    });

    return demand;
  }

  requestWaiver(
    auth: AuthenticatedContext,
    demandId: string,
    body: { requestedAmount: number; reason: string },
  ) {
    const demand = this.storage.db.demands.find((d) => d.id === demandId);
    if (!demand) throw new NotFoundException('Demand not found');
    if (body.requestedAmount <= 0 || body.requestedAmount > demand.balanceAmount) {
      throw new BadRequestException('Waiver amount must be between ₹1 and current balance');
    }

    demand.status = 'WAIVER_PENDING';
    demand.waiverRequest = {
      requestedAmount: body.requestedAmount,
      reason: body.reason,
      requestedBy: auth.user.id,
      requestedAt: new Date().toISOString(),
      requiredDesignation: body.requestedAmount > 2000 ? 'GIDC_ADMIN_OFFICER' : 'PT_OFFICER',
    };
    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: 'WAIVER_REQUESTED',
      entityType: 'Demand',
      entityId: demand.demandNo,
      summary: `Requested ₹${body.requestedAmount} waiver on ${demand.demandNo}`,
    });

    return demand;
  }

  decideWaiver(
    auth: AuthenticatedContext,
    demandId: string,
    body: { decision: 'APPROVED' | 'REJECTED' },
  ) {
    const demand = this.storage.db.demands.find((d) => d.id === demandId);
    if (!demand || !demand.waiverRequest) {
      throw new NotFoundException('Waiver request not found');
    }

    try {
      assertMakerChecker(demand.waiverRequest.requestedBy, auth.user.id, `Waiver ${demand.demandNo}`);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Maker-checker violation');
    }

    demand.waiverRequest.decision = body.decision;
    demand.waiverRequest.approvedBy = auth.user.id;
    demand.waiverRequest.approvedAt = new Date().toISOString();

    if (body.decision === 'APPROVED') {
      demand.waivedAmount += demand.waiverRequest.requestedAmount;
      demand.balanceAmount = Math.max(0, demand.balanceAmount - demand.waiverRequest.requestedAmount);
      demand.status = demand.balanceAmount === 0 ? 'PAID' : 'PARTIAL';
    } else {
      demand.status = 'OPEN';
    }

    this.storage.save();

    this.audit.log({
      actorId: auth.user.id,
      actorName: auth.user.fullName,
      actorRole: auth.user.role,
      action: `WAIVER_${body.decision}`,
      entityType: 'Demand',
      entityId: demand.demandNo,
      summary: `${body.decision} waiver of ₹${demand.waiverRequest.requestedAmount} on ${demand.demandNo}`,
    });

    return demand;
  }
}
