import { Controller, Get } from '@nestjs/common';
import { DatabaseHealthService } from './database-health.service.js';

@Controller('health/database')
export class DatabaseHealthController {
  constructor(private readonly databaseHealthService: DatabaseHealthService) {}

  @Get()
  check() {
    return this.databaseHealthService.check();
  }
}
