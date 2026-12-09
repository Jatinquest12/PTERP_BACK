import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { EngineService } from './engine.service.js';
import type { UnitCalcRequest } from './engine.service.js';

@Controller('engine')
export class EngineController {
  constructor(private readonly engineService: EngineService) {}

  @Post('calculate')
  calculate(@Body() body: UnitCalcRequest) {
    return this.engineService.calculateUnitReturn(body);
  }

  @Get('test-pack')
  runTestPack(@Query('ruleVersionId') ruleVersionId?: string) {
    return this.engineService.runVerificationTestPack(ruleVersionId);
  }
}
