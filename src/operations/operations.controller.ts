import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { HelpdeskTicket, TemplateConfig, VaultDocument, WorkflowSlaConfig } from '../common/types.js';
import { OperationsService } from './operations.service.js';

@Controller('operations')
export class OperationsController {
  constructor(private readonly opsService: OperationsService) {}

  @Get('public/reference')
  getPublicReference() {
    return this.opsService.getPublicReferenceData();
  }

  @UseGuards(SessionAuthGuard)
  @Get('units')
  listUnits(@Req() req: RequestWithAuth) {
    return this.opsService.listUnits(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['M'])
  @Post('estates')
  addEstate(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      code: string;
      nameEn: string;
      nameGu: string;
      region: string;
      jurisdictionId: string;
      district: string;
    },
  ) {
    return this.opsService.addEstate(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @Get('vault')
  listVault(@Req() req: RequestWithAuth, @Query('unitId') unitId?: string) {
    return this.opsService.listVaultDocuments(req.auth!, unitId);
  }

  @UseGuards(SessionAuthGuard)
  @Post('vault')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    }),
  )
  uploadVault(
    @Req() req: RequestWithAuth,
    @UploadedFile()
    file:
      | {
          buffer: Buffer;
          originalname: string;
          mimetype: string;
          size: number;
        }
      | undefined,
    @Body()
    body: {
      unitId?: string;
      category: VaultDocument['category'];
      title: string;
    } | undefined,
  ) {
    if (!file) throw new BadRequestException('A PDF file is required.');
    return this.opsService.uploadVaultDocument(req.auth!, body, file);
  }

  @UseGuards(SessionAuthGuard)
  @Get('vault/:id/download')
  async downloadVault(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
  ) {
    const file = await this.opsService.downloadVaultDocument(req.auth!, id);
    const safeFileName = file.fileName.replace(/[^A-Za-z0-9._-]/g, '_');
    return new StreamableFile(file.stream, {
      type: 'application/pdf',
      disposition: `attachment; filename="${safeFileName}"`,
      length: file.size,
    });
  }

  @UseGuards(SessionAuthGuard)
  @Get('notifications')
  listNotifications(@Req() req: RequestWithAuth) {
    return this.opsService.listNotifications(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Patch('notifications/:id/read')
  markRead(@Param('id') id: string) {
    return this.opsService.markNotificationRead(id);
  }

  @UseGuards(SessionAuthGuard)
  @Get('dashboard')
  getDashboard(@Req() req: RequestWithAuth) {
    return this.opsService.getDashboard(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Get('reports')
  getReport(
    @Req() req: RequestWithAuth,
    @Query('type') type = 'FILING',
    @Query('period') period?: string,
    @Query('estateId') estateId?: string,
  ) {
    return this.opsService.generateReport(req.auth!, { type, period, estateId });
  }

  @UseGuards(SessionAuthGuard)
  @Get('templates')
  listTemplates() {
    return this.opsService.listTemplates();
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['M'])
  @Patch('templates/:id')
  updateTemplate(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: Partial<TemplateConfig>,
  ) {
    return this.opsService.updateTemplate(req.auth!, id, body);
  }

  @UseGuards(SessionAuthGuard)
  @Get('workflows')
  listWorkflows() {
    return this.opsService.listWorkflows();
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['M'])
  @Patch('workflows/:id')
  updateWorkflow(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: Partial<WorkflowSlaConfig>,
  ) {
    return this.opsService.updateWorkflow(req.auth!, id, body);
  }

  @UseGuards(SessionAuthGuard)
  @Get('audit-logs')
  listAuditLogs(@Req() req: RequestWithAuth) {
    return this.opsService.listAuditLogs(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Get('audit-logs/verify')
  verifyAudit() {
    return this.opsService.verifyAuditChain();
  }

  @UseGuards(SessionAuthGuard)
  @Get('tickets')
  listTickets(@Req() req: RequestWithAuth) {
    return this.opsService.listTickets(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Post('tickets')
  createTicket(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      category: HelpdeskTicket['category'];
      severity: HelpdeskTicket['severity'];
      subject: string;
      description: string;
    },
  ) {
    return this.opsService.createTicket(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @Patch('tickets/:id')
  updateTicket(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { status: HelpdeskTicket['status']; resolutionNotes: string },
  ) {
    return this.opsService.updateTicket(req.auth!, id, body);
  }
}
