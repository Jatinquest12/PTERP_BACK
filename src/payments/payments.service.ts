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
  ChallanRecord,
  DemandRecord,
  PaymentException,
  CertificateRecord,
} from '../common/types.js';
import {
  WorkflowPersistenceService,
  type WorkflowEntityType,
  type WorkflowRecord,
} from '../database/workflow-persistence.service.js';
import { GidcMasterPersistenceService } from '../database/gidc-master-persistence.service.js';
import { RegistrationPersistenceService } from '../registrations/registration-persistence.service.js';
import { assertProductionDependencies } from '../common/production-readiness.js';
import { requireSimulationEnabled } from '../common/runtime-config.js';

@Injectable()
export class PaymentsService {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @Optional() private readonly workflowPersistence?: WorkflowPersistenceService,
    @Optional() private readonly masterPersistence?: GidcMasterPersistenceService,
    @Optional() private readonly registrationPersistence?: RegistrationPersistenceService,
  ) {
    assertProductionDependencies('PaymentsService', {
      workflowPersistence,
      masterPersistence,
      registrationPersistence,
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
    if (this.workflowPersistence) await this.workflowPersistence.save(entityType, record);
    else this.storage.save();
  }

  async listChallans(auth: AuthenticatedContext): Promise<ChallanRecord[]> {
    const list = await this.listWorkflow('CHALLAN', this.storage.db.challans);
    if (auth.effectiveRole === 'UNIT') {
      return list.filter((c) => c.unitId === auth.user.unitId);
    }
    if (auth.effectiveRole === 'ASSOCIATE') {
      return list.filter((c) => auth.authorisedUnitIds.includes(c.unitId));
    }
    return list;
  }

  listExceptions() {
    return this.listWorkflow('PAYMENT_EXCEPTION', this.storage.db.paymentExceptions);
  }

  async listDemands(auth: AuthenticatedContext): Promise<DemandRecord[]> {
    const list = await this.listWorkflow('DEMAND', this.storage.db.demands);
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

  async generateChallan(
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
  ): Promise<ChallanRecord> {
    const unitId = body.unitId ?? auth.user.unitId;
    if (!unitId) throw new BadRequestException('unitId is required');
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const totalAmount =
      Math.max(0, body.taxAmount) +
      Math.max(0, body.lateFee ?? 0) +
      Math.max(0, body.interest ?? 0) +
      Math.max(0, body.penalty ?? 0);

    if (totalAmount <= 0) {
      throw new BadRequestException('Challan amount must be greater than zero');
    }

    const challans = await this.listWorkflow('CHALLAN', this.storage.db.challans);
    const challanNo = `CHL-${body.period.replace('-', '')}-${String(
      challans.length + 201,
    ).padStart(4, '0')}`;

    const challan: ChallanRecord = {
      id: `CHL-${randomUUID()}`,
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

    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('CHALLAN', challan);
    } else {
      this.storage.db.challans.unshift(challan);
      this.storage.save();
    }

    await this.audit.log({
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
  async payChallan(
    auth: AuthenticatedContext,
    id: string,
    body: {
      paymentMode: NonNullable<ChallanRecord['paymentMode']>;
      simulateOutcome?: 'SUCCESS' | 'PENDING' | 'FAILED';
    },
  ) {
    requireSimulationEnabled('Payment');
    const challan = await this.findWorkflow(
      'CHALLAN',
      id,
      this.storage.db.challans,
    );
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
    const gatewayRef = `SIM-PAY-${randomUUID()}`;
    challan.paymentMode = body.paymentMode;
    challan.gatewayRef = gatewayRef;
    challan.simulationStatus = 'SIMULATED';

    if (outcome === 'FAILED') {
      challan.status = 'FAILED';
      const exception: PaymentException = {
        id: `EXC-${randomUUID()}`,
        challanNo: challan.challanNo,
        unitId: challan.unitId,
        unitName: challan.unitName,
        amount: challan.totalAmount,
        gatewayRef,
        reason: 'Gateway payment failed / timed out during debit confirmation',
        source: 'SIMULATED_GATEWAY',
        status: 'OPEN',
        assignedToRole: 'ACCOUNTS_OFFICER',
        createdAt: new Date().toISOString(),
      };
      if (this.workflowPersistence) {
        await Promise.all([
          this.workflowPersistence.save('CHALLAN', challan),
          this.workflowPersistence.insert('PAYMENT_EXCEPTION', exception),
        ]);
      } else {
        this.storage.db.paymentExceptions.unshift(exception);
        this.storage.save();
      }
      return { challan, status: 'FAILED', simulated: true, message: 'Simulated payment failure; no funds were moved.' };
    }

    if (outcome === 'PENDING') {
      challan.status = 'PENDING_BANK';
      const exception: PaymentException = {
        id: `EXC-${randomUUID()}`,
        challanNo: challan.challanNo,
        unitId: challan.unitId,
        unitName: challan.unitName,
        amount: challan.totalAmount,
        gatewayRef,
        reason: 'Bank scroll pending CIN confirmation',
        source: 'SIMULATED_TREASURY',
        status: 'OPEN',
        assignedToRole: 'ACCOUNTS_OFFICER',
        createdAt: new Date().toISOString(),
      };
      if (this.workflowPersistence) {
        await Promise.all([
          this.workflowPersistence.save('CHALLAN', challan),
          this.workflowPersistence.insert('PAYMENT_EXCEPTION', exception),
        ]);
      } else {
        this.storage.db.paymentExceptions.unshift(exception);
        this.storage.save();
      }
      return { challan, status: 'PENDING_BANK', simulated: true, message: 'Simulated pending payment; no funds were moved.' };
    }

    return { ...(await this.markChallanPaid(challan, auth, gatewayRef)), simulated: true };
  }

  private async markChallanPaid(challan: ChallanRecord, auth: AuthenticatedContext, gatewayRef: string) {
    const paidAt = new Date().toISOString();
    const certificates = this.registrationPersistence
      ? await this.registrationPersistence.listCertificates()
      : this.storage.db.certificates;
    const receiptNo = `RCPT-${challan.period.replace('-', '')}-${String(
      certificates.length + 300,
    )}`;
    const qrToken = `QR-${receiptNo}`;

    challan.status = 'PAID';
    challan.gatewayRef = gatewayRef;
    challan.receiptNo = receiptNo;
    challan.qrToken = qrToken;
    challan.paidAt = paidAt;

    // Update linked return
    if (challan.returnId) {
      const ret = await this.findWorkflow(
        'PT_RETURN',
        challan.returnId,
        this.storage.db.returns,
      );
      if (ret && ret.status === 'FILED_UNPAID') {
        ret.status = 'FILED_PAID';
        await this.saveWorkflow('PT_RETURN', ret);
      }
    }

    // Update open demands for period if penalty/demand challan
    if (challan.penalty > 0) {
      const demands = await this.listWorkflow('DEMAND', this.storage.db.demands);
      for (const d of demands) {
        if (d.unitId === challan.unitId && d.period === challan.period && d.balanceAmount > 0) {
          const applied = Math.min(d.balanceAmount, challan.penalty);
          d.paidAmount += applied;
          d.balanceAmount -= applied;
          d.status = d.balanceAmount === 0 ? 'PAID' : 'PARTIAL';
          await this.saveWorkflow('DEMAND', d);
        }
      }
    }

    // Resolve non-payer defaulter records
    const defaulters = await this.listWorkflow(
      'DEFAULTER',
      this.storage.db.defaulters,
    );
    for (const def of defaulters) {
      if (def.unitId === challan.unitId && def.period === challan.period) {
        def.status = 'RESOLVED';
        await this.saveWorkflow('DEFAULTER', def);
      }
    }

    // Issue QR Receipt
    const receipt: CertificateRecord = {
      id: `CERT-RCPT-${randomUUID()}`,
      certificateNo: receiptNo,
      type: 'RECEIPT',
      unitId: challan.unitId,
      unitName: challan.unitName,
      applicationOrRefNo: challan.challanNo,
      issuedAt: paidAt,
      status: 'VALID',
      simulationStatus: 'SIMULATED',
      qrToken,
      payloadSummary: `PT Payment Receipt | ₹${challan.totalAmount} | Ref ${gatewayRef}`,
    };

    if (this.workflowPersistence) {
      await this.workflowPersistence.save('CHALLAN', challan);
    } else {
      this.storage.save();
    }
    if (this.registrationPersistence) {
      await this.registrationPersistence.saveCertificate(receipt);
    } else {
      this.storage.db.certificates.unshift(receipt);
      this.storage.save();
    }

    await this.audit.log({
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
  async runAutoReconciliation(auth: AuthenticatedContext) {
    let reconciledCount = 0;
    const challans = await this.listWorkflow('CHALLAN', this.storage.db.challans);
    for (const c of challans) {
      if (c.status === 'PAID' && !c.reconciled) {
        c.reconciled = true;
        c.reconciledAt = new Date().toISOString();
        c.reconciledBy = auth.user.id;
        reconciledCount += 1;
        await this.saveWorkflow('CHALLAN', c);

        if (c.returnId) {
          const ret = await this.findWorkflow(
            'PT_RETURN',
            c.returnId,
            this.storage.db.returns,
          );
          if (ret && ret.status === 'FILED_PAID') {
            ret.status = 'CLOSED';
            await this.saveWorkflow('PT_RETURN', ret);
          }
        }
      }
    }

    await this.audit.log({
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

  async resolveException(
    auth: AuthenticatedContext,
    exceptionId: string,
    body: { action: 'MATCH_AND_MARK_PAID' | 'REFUND_DUPLICATE'; note: string },
  ) {
    const exc = await this.findWorkflow(
      'PAYMENT_EXCEPTION',
      exceptionId,
      this.storage.db.paymentExceptions,
    );
    if (!exc) throw new NotFoundException('Payment exception not found');

    exc.resolutionNote = body.note;
    exc.resolvedAt = new Date().toISOString();

    if (body.action === 'MATCH_AND_MARK_PAID') {
      exc.status = 'RESOLVED_MATCHED';
      const challans = await this.listWorkflow('CHALLAN', this.storage.db.challans);
      const challan = challans.find((c) => c.challanNo === exc.challanNo);
      if (challan && challan.status !== 'PAID') {
        challan.reconciled = true;
        challan.reconciledAt = exc.resolvedAt;
        challan.reconciledBy = auth.user.id;
        await this.markChallanPaid(challan, auth, exc.gatewayRef);
      }
    } else {
      exc.status = 'RESOLVED_REFUNDED';
    }

    await this.saveWorkflow('PAYMENT_EXCEPTION', exc);

    await this.audit.log({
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
  async raisePenaltyDemand(
    auth: AuthenticatedContext,
    body: { unitId: string; period: string; amount: number; reason: string; dueDate: string },
  ): Promise<DemandRecord> {
    const unit = this.masterPersistence
      ? await this.masterPersistence.findUnit(body.unitId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        })
      : this.storage.db.units.find((u) => u.id === body.unitId);
    if (!unit) throw new NotFoundException('Unit not found');

    const demands = await this.listWorkflow('DEMAND', this.storage.db.demands);
    const demand: DemandRecord = {
      id: `DEM-${randomUUID()}`,
      demandNo: `DEM-2026-${String(demands.length + 301).padStart(4, '0')}`,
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

    if (this.workflowPersistence) {
      await this.workflowPersistence.insert('DEMAND', demand);
    } else {
      this.storage.db.demands.unshift(demand);
      this.storage.save();
    }

    await this.audit.log({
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

  async requestWaiver(
    auth: AuthenticatedContext,
    demandId: string,
    body: { requestedAmount: number; reason: string },
  ) {
    const demand = await this.findWorkflow(
      'DEMAND',
      demandId,
      this.storage.db.demands,
    );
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
    await this.saveWorkflow('DEMAND', demand);

    await this.audit.log({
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

  async decideWaiver(
    auth: AuthenticatedContext,
    demandId: string,
    body: { decision: 'APPROVED' | 'REJECTED' },
  ) {
    const demand = await this.findWorkflow(
      'DEMAND',
      demandId,
      this.storage.db.demands,
    );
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

    await this.saveWorkflow('DEMAND', demand);

    await this.audit.log({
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
