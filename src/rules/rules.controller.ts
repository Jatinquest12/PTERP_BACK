import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import { RulesService } from './rules.service.js';
import type { ProposeRuleDto } from './rules.service.js';

@Controller('rules')
export class RulesController {
  constructor(private readonly rulesService: RulesService) {}

  // Public area: notified slabs, rules, due dates (no login required)
  @Get('public/active')
  getPublicActiveRule(@Query('period') period?: string) {
    return this.rulesService.getActiveRule(period ?? '2026-12');
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['V', 'M'])
  @Get()
  listAllRules() {
    return this.rulesService.listRules();
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['M'])
  @Post('propose')
  proposeRule(@Body() body: ProposeRuleDto, @Req() req: RequestWithAuth) {
    return this.rulesService.proposeRuleVersion(body, req.auth!.user);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['V', 'M'])
  @Get(':id/simulate')
  simulateImpact(@Param('id') id: string) {
    return this.rulesService.simulateImpact(id);
  }

  @UseGuards(SessionAuthGuard)
  @RequirePermission('RULE_TABLES_MASTERS', ['M'])
  @Post(':id/decide')
  decideRule(
    @Param('id') id: string,
    @Body() body: { decision: 'APPROVE' | 'REJECT' },
    @Req() req: RequestWithAuth,
  ) {
    return this.rulesService.decideRuleVersion(id, body.decision, req.auth!.user);
  }
}
