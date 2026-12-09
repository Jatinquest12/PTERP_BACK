import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { RegistrationApplication } from '../common/types.js';
import { RegistrationsService } from './registrations.service.js';

@Controller('registrations')
export class RegistrationsController {
  constructor(private readonly regService: RegistrationsService) {}

  // Public tracker (Section 4)
  @Get('public/track')
  trackPublic(@Query('applicationNo') applicationNo: string) {
    return this.regService.trackPublicByApplicationNo(applicationNo ?? '');
  }

  // Public QR verification (CT-01)
  @Get('public/verify/:code')
  verifyCertificate(@Param('code') code: string) {
    return this.regService.verifyPublicCertificate(code);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('REGISTRATION', ['S', 'P', 'V', 'A'])
  @Get()
  listApplications(@Req() req: RequestWithAuth) {
    return this.regService.listApplications(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('REGISTRATION', ['S', 'P', 'V', 'A'])
  @Get('certificates')
  listCertificates(@Req() req: RequestWithAuth) {
    return this.regService.listCertificates(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('REGISTRATION', ['S', 'P'])
  @Post()
  submitApplication(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      type: RegistrationApplication['type'];
      unitId?: string;
      unitName: string;
      pan: string;
      constitution: string;
      estateId: string;
      address: string;
      headcount: number;
      bankAccount: string;
      ifsc: string;
      signatoryName: string;
      documents: Array<{ docType: string; fileName: string; fileSizeKb: number; mimeType: string }>;
    },
  ) {
    return this.regService.submitApplication(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('REGISTRATION', ['S', 'P'])
  @Post(':id/reply')
  replyToQuery(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { replyNote: string; docFileName?: string },
  ) {
    return this.regService.replyToQuery(req.auth!, id, body);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('REGISTRATION', ['A'])
  @Post(':id/officer-action')
  officerAction(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { action: 'RAISE_QUERY' | 'APPROVE' | 'REJECT'; note: string },
  ) {
    return this.regService.officerAction(req.auth!, id, body);
  }
}
