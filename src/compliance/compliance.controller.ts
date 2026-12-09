import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { AppealRecord, RefundClaim } from '../common/types.js';
import { ComplianceService } from './compliance.service.js';

@Controller('compliance')
@UseGuards(SessionAuthGuard)
export class ComplianceController {
  constructor(private readonly complianceService: ComplianceService) {}

  // Scrutiny & Assessment
  @RequirePermission('SCRUTINY_ASSESSMENT', ['S', 'P', 'V', 'A'])
  @Get('scrutiny')
  listScrutiny(@Req() req: RequestWithAuth) {
    return this.complianceService.listScrutinyCases(req.auth!);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('scrutiny/:id/notice')
  issueNotice(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { templateCode: string; subject: string; bodyText: string; replyDueDate: string },
  ) {
    return this.complianceService.issueNotice(req.auth!, id, body);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['S', 'P'])
  @Post('scrutiny/:id/reply')
  submitReply(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { explanation: string; attachmentName?: string },
  ) {
    return this.complianceService.submitReply(req.auth!, id, body);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('scrutiny/:id/hearing')
  scheduleHearing(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { scheduledAt: string; mode: 'ONLINE' | 'IN_PERSON'; proceedings?: string },
  ) {
    return this.complianceService.scheduleHearing(req.auth!, id, body);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('scrutiny/:id/order-prepare')
  prepareOrder(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: {
      isBestJudgment: boolean;
      computedLiability: number;
      penaltyAmount: number;
      interestAmount: number;
      summary: string;
    },
  ) {
    return this.complianceService.prepareAssessmentOrder(req.auth!, id, body);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('scrutiny/:id/order-approve')
  approveOrder(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.complianceService.approveAssessmentOrder(req.auth!, id);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('scrutiny/:id/rectify')
  rectifyOrder(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { revisedLiability: number; rectificationNote: string },
  ) {
    return this.complianceService.rectifyOrder(req.auth!, id, body);
  }

  // Refunds
  @RequirePermission('REFUND', ['S', 'P', 'V', 'A'])
  @Get('refunds')
  listRefunds(@Req() req: RequestWithAuth) {
    return this.complianceService.listRefundClaims(req.auth!);
  }

  @RequirePermission('REFUND', ['S', 'P'])
  @Post('refunds')
  submitRefund(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId?: string;
      period: string;
      excessAmount: number;
      mode: RefundClaim['mode'];
      reason: string;
      supportingDoc: string;
    },
  ) {
    return this.complianceService.submitRefundClaim(req.auth!, body);
  }

  @RequirePermission('REFUND', ['A'])
  @Post('refunds/:id/action')
  processRefund(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { action: 'VERIFY' | 'APPROVE' | 'ISSUE_PAYMENT_ADVICE' | 'REJECT' },
  ) {
    return this.complianceService.processRefundClaim(req.auth!, id, body);
  }

  // Appeals
  @RequirePermission('APPEAL', ['S', 'P', 'V', 'A'])
  @Get('appeals')
  listAppeals(@Req() req: RequestWithAuth) {
    return this.complianceService.listAppeals(req.auth!);
  }

  @RequirePermission('APPEAL', ['S', 'P'])
  @Post('appeals')
  fileAppeal(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId?: string;
      orderNo: string;
      demandId?: string;
      disputedAmount: number;
      grounds: string;
      attachmentName: string;
    },
  ) {
    return this.complianceService.fileAppeal(req.auth!, body);
  }

  @RequirePermission('APPEAL', ['A'])
  @Post('appeals/:id/decide')
  decideAppeal(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: {
      action: 'SCHEDULE_HEARING' | 'PASS_ORDER';
      hearingDate?: string;
      hearingNotes?: string;
      outcome?: AppealRecord['outcome'];
      revisedAmount?: number;
      orderSummary?: string;
    },
  ) {
    return this.complianceService.decideAppeal(req.auth!, id, body);
  }

  // Defaulters
  @RequirePermission('DEFAULTERS_RECOVERY', ['V', 'A'])
  @Get('defaulters')
  listDefaulters(@Req() req: RequestWithAuth) {
    return this.complianceService.listDefaulters(req.auth!);
  }

  @RequirePermission('DEFAULTERS_RECOVERY', ['A'])
  @Post('defaulters/:id/action')
  actionDefaulter(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { action: 'SEND_REMINDER' | 'ISSUE_RECOVERY_NOTICE' | 'RECOMMEND_CANCELLATION' },
  ) {
    return this.complianceService.actionDefaulter(req.auth!, id, body);
  }
}
