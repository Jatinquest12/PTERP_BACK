import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { ChallanRecord, HrPtSubmissionStatus } from '../common/types.js';
import { HrSubmissionsService } from './hr-submissions.service.js';

@Controller('hr-submissions')
@UseGuards(SessionAuthGuard)
export class HrSubmissionsController {
  constructor(private readonly service: HrSubmissionsService) {}

  @Get('hr-dashboard')
  getHrDashboard(@Req() req: RequestWithAuth) {
    return this.service.getHrDashboard(req.auth!);
  }

  @Get('accounts-dashboard')
  getAccountsDashboard(@Req() req: RequestWithAuth) {
    return this.service.getAccountsDashboard(req.auth!);
  }

  @Get('history')
  getPtHistory(
    @Req() req: RequestWithAuth,
    @Query('financialYear') financialYear?: string,
    @Query('period') period?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('submissionStatus') submissionStatus?: string,
    @Query('minEmployees') minEmployees?: string,
  ) {
    return this.service.getPtHistory(req.auth!, {
      financialYear,
      period,
      paymentStatus,
      submissionStatus,
      minEmployees: minEmployees !== undefined && minEmployees !== '' ? Number(minEmployees) : undefined,
    });
  }

  @Post('calculate')
  calculatePreview(
    @Req() req: RequestWithAuth,
    @Body() body: { period: string; financialYear?: string },
  ) {
    return this.service.calculatePreview(req.auth!, body);
  }

  @Post()
  createOrSaveStatement(
    @Req() req: RequestWithAuth,
    @Body() body: { period: string; financialYear?: string; remarks?: string; draft?: boolean },
  ) {
    return this.service.createOrSaveStatement(req.auth!, body);
  }

  @Get()
  listSubmissions(
    @Req() req: RequestWithAuth,
    @Query('period') period?: string,
    @Query('status') status?: HrPtSubmissionStatus,
  ) {
    return this.service.listSubmissions(req.auth!, { period, status });
  }

  @Get(':id')
  getSubmissionDetail(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.service.getSubmissionDetail(req.auth!, id);
  }

  @Delete(':id')
  deleteDraft(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.service.deleteDraftStatement(req.auth!, id);
  }

  @Post(':id/submit')
  submitToAccounts(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body?: { remarks?: string },
  ) {
    return this.service.submitToAccounts(req.auth!, id, body);
  }

  @Post(':id/unit-admin-review')
  unitAdminReview(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { decision: 'APPROVE' | 'REJECT'; reason?: string },
  ) {
    return this.service.unitAdminReviewSubmission(req.auth!, id, body);
  }

  @Post(':id/revise')
  reviseSubmission(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body?: { reason?: string },
  ) {
    return this.service.reviseSubmission(req.auth!, id, body);
  }

  @Get(':id/export.csv')
  async exportCsv(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { filename, csvText } = await this.service.exportStatementCsv(
      req.auth!,
      id,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvText);
  }

  @Get(':id/export.pdf')
  async exportPdf(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { filename, buffer } = await this.service.exportStatementPdf(
      req.auth!,
      id,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  @Post(':id/review')
  reviewSubmission(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { decision: 'UNDER_REVIEW' | 'APPROVE' | 'REJECT'; reason?: string },
  ) {
    return this.service.reviewSubmission(req.auth!, id, body);
  }

  @Post(':id/challan')
  generateChallan(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body?: { lateFee?: number; interest?: number; adjustments?: number },
  ) {
    return this.service.generateConsolidatedChallan(req.auth!, id, body);
  }

  @Post(':id/pay')
  paySubmission(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: {
      paymentMode: NonNullable<ChallanRecord['paymentMode']>;
      simulateOutcome?: 'SUCCESS' | 'PENDING' | 'FAILED';
      idempotencyKey?: string;
    },
  ) {
    return this.service.payConsolidatedSubmission(req.auth!, id, body);
  }

  @Post(':id/verify-payment')
  verifyPayment(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body?: { simulateOutcome?: 'SUCCESS' | 'FAILED' },
  ) {
    return this.service.verifyPendingPayment(req.auth!, id, body);
  }

  @Get(':id/receipt')
  getReceipt(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.service.getConsolidatedReceiptData(req.auth!, id);
  }

  @Get(':id/receipt.pdf')
  async getReceiptPdf(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { filename, buffer } =
      await this.service.generateConsolidatedReceiptPdf(req.auth!, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  @Patch(':id/employee-bank')
  updateEmployeeBankDetails(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: {
      items: Array<{
        employeeId: string;
        bankAccountNo?: string;
        ifscCode?: string;
        bankName?: string;
        netPayableSalary?: number;
      }>;
    },
  ) {
    return this.service.updateEmployeeBankDetails(req.auth!, id, body);
  }

  @Get(':id/bank-template.csv')
  async getBankTemplateCsv(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { filename, csvText } = await this.service.getBankTemplateCsv(
      req.auth!,
      id,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvText);
  }

  @Post(':id/employee-bank-bulk')
  bulkUploadEmployeeBankDetails(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { csvText?: string; fileBase64?: string },
  ) {
    return this.service.bulkUploadEmployeeBankDetails(req.auth!, id, body);
  }

  @Get(':id/bank-payout.csv')
  async getBankPayoutCsv(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { filename, csvText } = await this.service.exportBankPayoutCsv(
      req.auth!,
      id,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvText);
  }

  @Post(':id/salary-review')
  reviewSalaryPayout(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { decision: 'APPROVE' | 'REJECT'; reason?: string },
  ) {
    return this.service.reviewSalaryPayout(req.auth!, id, body);
  }

  @Post(':id/salary-pay')
  payNetSalaryBatch(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: {
      paymentMode: 'NEFT_RTGS' | 'IMPS' | 'BANK_TRANSFER' | 'UPI';
    },
  ) {
    return this.service.payNetSalaryBatch(req.auth!, id, body);
  }

  @Get(':id/salary-receipt.pdf')
  async getSalaryReceiptPdf(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { filename, buffer } = await this.service.generateSalaryReceiptPdf(
      req.auth!,
      id,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }
}
