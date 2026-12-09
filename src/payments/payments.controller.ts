import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { ChallanRecord } from '../common/types.js';
import { PaymentsService } from './payments.service.js';

@Controller('payments')
@UseGuards(SessionAuthGuard)
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('challans')
  listChallans(@Req() req: RequestWithAuth) {
    return this.paymentsService.listChallans(req.auth!);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['A', 'V'])
  @Get('exceptions')
  listExceptions() {
    return this.paymentsService.listExceptions();
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('demands')
  listDemands(@Req() req: RequestWithAuth) {
    return this.paymentsService.listDemands(req.auth!);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P'])
  @Post('challans')
  generateChallan(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId?: string;
      period: string;
      taxAmount: number;
      lateFee?: number;
      interest?: number;
      penalty?: number;
      demandId?: string;
    },
  ) {
    return this.paymentsService.generateChallan(req.auth!, body);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P'])
  @Post('challans/:id/pay')
  payChallan(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: {
      paymentMode: NonNullable<ChallanRecord['paymentMode']>;
      simulateOutcome?: 'SUCCESS' | 'PENDING' | 'FAILED';
    },
  ) {
    return this.paymentsService.payChallan(req.auth!, id, body);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['A'])
  @Post('reconcile')
  reconcile(@Req() req: RequestWithAuth) {
    return this.paymentsService.runAutoReconciliation(req.auth!);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['A'])
  @Post('exceptions/:id/resolve')
  resolveException(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { action: 'MATCH_AND_MARK_PAID' | 'REFUND_DUPLICATE'; note: string },
  ) {
    return this.paymentsService.resolveException(req.auth!, id, body);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('demands/penalty')
  raisePenalty(
    @Req() req: RequestWithAuth,
    @Body() body: { unitId: string; period: string; amount: number; reason: string; dueDate: string },
  ) {
    return this.paymentsService.raisePenaltyDemand(req.auth!, body);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P'])
  @Post('demands/:id/waiver')
  requestWaiver(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { requestedAmount: number; reason: string },
  ) {
    return this.paymentsService.requestWaiver(req.auth!, id, body);
  }

  @RequirePermission('SCRUTINY_ASSESSMENT', ['A'])
  @Post('demands/:id/waiver-decide')
  decideWaiver(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { decision: 'APPROVED' | 'REJECTED' },
  ) {
    return this.paymentsService.decideWaiver(req.auth!, id, body);
  }
}
