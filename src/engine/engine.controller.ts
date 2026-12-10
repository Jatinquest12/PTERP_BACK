import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import {
  AllowRoles,
  RequirePermission,
  SessionAuthGuard,
} from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import { EngineService } from './engine.service.js';
import type { AuthorizedUnitCalcRequest } from './engine.service.js';

@Controller('engine')
@UseGuards(SessionAuthGuard)
export class EngineController {
  constructor(private readonly engineService: EngineService) {}

  @AllowRoles('UNIT', 'ASSOCIATE', 'PT_OFFICER')
  @RequirePermission('RETURN_FILING', ['S', 'P', 'V'])
  @Post('calculate')
  calculate(@Req() req: RequestWithAuth, @Body() body: AuthorizedUnitCalcRequest) {
    return this.engineService.calculateForAuthorizedUser(req.auth!, body);
  }

  @AllowRoles('SYSTEM_ADMIN', 'LEADERSHIP_AUDITOR')
  @RequirePermission('RULE_TABLES_MASTERS', ['V', 'M'])
  @Get('test-pack')
  runTestPack(@Req() req: RequestWithAuth, @Query('ruleVersionId') ruleVersionId?: string) {
    return this.engineService.runAuthorizedVerificationTestPack(req.auth!, ruleVersionId);
  }
}
