import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { PtReturnRecord } from '../common/types.js';
import { ReturnsService } from './returns.service.js';

@Controller('returns')
@UseGuards(SessionAuthGuard)
export class ReturnsController {
  constructor(private readonly returnsService: ReturnsService) {}

  @RequirePermission('RETURN_FILING', ['S', 'P', 'V'])
  @Get()
  listReturns(@Req() req: RequestWithAuth, @Query('unitId') unitId?: string) {
    return this.returnsService.listReturns(req.auth!, unitId);
  }

  @RequirePermission('RETURN_FILING', ['S', 'P', 'V'])
  @Get('calendar')
  getCalendar(@Req() req: RequestWithAuth, @Query('unitId') unitId?: string) {
    return this.returnsService.getFilingCalendar(req.auth!, unitId);
  }

  @RequirePermission('RETURN_FILING', ['S', 'P'])
  @Post('prepare')
  prepareReturn(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId?: string;
      period: string;
      returnType: PtReturnRecord['returnType'];
      originalReturnId?: string;
      filingDate?: string;
      submitForSignatory?: boolean;
    },
  ) {
    return this.returnsService.prepareReturn(req.auth!, body);
  }

  @RequirePermission('RETURN_FILING', ['S', 'P'])
  @Post(':id/submit-for-signatory')
  submitForSignatory(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.returnsService.submitDraftForSignatory(req.auth!, id);
  }

  @RequirePermission('RETURN_FILING', ['S'])
  @Post(':id/sign')
  signAndFile(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { eSignMethod: 'AADHAAR_ESIGN' | 'DSC'; eSignOtpOrPin: string },
  ) {
    return this.returnsService.signAndFileReturn(req.auth!, id, body);
  }
}
