import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Param,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { ChallanRecord } from '../common/types.js';
import { PaymentsService } from './payments.service.js';
import { PtReceiptPdfService } from './pt-receipt-pdf.service.js';
import {
  getPtPayrollTemplateCsv,
  getPtPayrollTemplateXlsx,
} from './pt-statement-import.js';

@Controller('payments')
@UseGuards(SessionAuthGuard)
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly receiptPdf: PtReceiptPdfService,
  ) {}

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('challans')
  listChallans(@Req() req: RequestWithAuth) {
    return this.paymentsService.listChallans(req.auth!);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements')
  listPtStatements(@Req() req: RequestWithAuth) {
    return this.paymentsService.listPtStatements(req.auth!);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements/template.csv')
  downloadPtStatementTemplateCsv(@Res() res: Response) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="ptax_payroll_template.csv"',
    );
    res.send(getPtPayrollTemplateCsv());
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements/template.xlsx')
  downloadPtStatementTemplateXlsx(@Res() res: Response) {
    const buffer = getPtPayrollTemplateXlsx();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="ptax_payroll_template.xlsx"',
    );
    res.send(buffer);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'A'])
  @Post('pt-statements/preview')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  previewPtStatement(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId: string;
      unitName: string;
      period: string;
      projectName?: string;
    },
    @UploadedFile()
    file: { buffer: Buffer; originalname: string } | undefined,
  ) {
    if (file) {
      const lower = file.originalname.toLowerCase();
      if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) {
        throw new BadRequestException(
          'Upload a .csv or .xlsx file. Legacy .xls files are not supported.',
        );
      }
    }
    return this.paymentsService.previewPtStatement(req.auth!, body, file);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'A'])
  @Post('pt-statements/import')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  importPtStatement(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId: string;
      unitName: string;
      period: string;
      projectName?: string;
    },
    @UploadedFile()
    file: { buffer: Buffer; originalname: string } | undefined,
  ) {
    if (file) {
      const lower = file.originalname.toLowerCase();
      if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) {
        throw new BadRequestException(
          'Upload a .csv or .xlsx file. Legacy .xls files are not supported.',
        );
      }
    }
    return this.paymentsService.importPtStatement(req.auth!, body, file);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P'])
  @Post('pt-statements/:id/challan')
  createPtStatementChallan(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
  ) {
    return this.paymentsService.createChallanFromPtStatement(req.auth!, id);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements/:id/employees')
  listPtStatementEmployees(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
  ) {
    return this.paymentsService.listPtStatementLines(req.auth!, id);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements/:id/payments')
  listPtStatementPayments(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
  ) {
    return this.paymentsService.listPtStatementPayments(req.auth!, id);
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P'])
  @Post('pt-statements/:id/payments')
  createPtPaymentOrder(
    @Req() req: RequestWithAuth,
    @Param('id') statementId: string,
    @Body()
    body: {
      lineIds?: string[];
      paymentMode: 'UPI' | 'CARD' | 'NET_BANKING';
      idempotencyKey: string;
    },
  ) {
    return this.paymentsService.createPtPaymentOrder(
      req.auth!,
      statementId,
      body,
    );
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P'])
  @Post('pt-statements/:statementId/payments/:paymentId/confirm')
  confirmPtPayment(
    @Req() req: RequestWithAuth,
    @Param('statementId') statementId: string,
    @Param('paymentId') paymentId: string,
    @Body() body: { outcome?: 'SUCCESS' | 'FAILED' },
  ) {
    if (body.outcome && !['SUCCESS', 'FAILED'].includes(body.outcome)) {
      throw new BadRequestException('Payment outcome must be SUCCESS or FAILED.');
    }
    return this.paymentsService.confirmPtPayment(
      req.auth!,
      statementId,
      paymentId,
      body.outcome ?? 'SUCCESS',
    );
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements/:statementId/payments/:paymentId/receipt')
  getPtPaymentReceipt(
    @Req() req: RequestWithAuth,
    @Param('statementId') statementId: string,
    @Param('paymentId') paymentId: string,
  ) {
    return this.paymentsService.getPtPaymentReceipt(
      req.auth!,
      statementId,
      paymentId,
    );
  }

  @RequirePermission('PAYMENT_CHALLAN', ['S', 'P', 'V', 'A'])
  @Get('pt-statements/:statementId/payments/:paymentId/receipt.pdf')
  async downloadPtPaymentReceipt(
    @Req() req: RequestWithAuth,
    @Param('statementId') statementId: string,
    @Param('paymentId') paymentId: string,
    @Res() response: Response,
  ): Promise<void> {
    const data = await this.paymentsService.getPtPaymentReceipt(
      req.auth!,
      statementId,
      paymentId,
    );
    const pdf = await this.receiptPdf.render(data);
    response
      .set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${data.payment.receiptNumber}.pdf"`,
        'Content-Length': String(pdf.length),
        'Cache-Control': 'private, no-store',
      })
      .send(pdf);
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
