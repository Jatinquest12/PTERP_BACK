import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { AuditService } from './common/audit.service.js';
import { SessionAuthGuard } from './common/auth.guard.js';
import { StorageService } from './common/storage.service.js';
import { ComplianceController } from './compliance/compliance.controller.js';
import { ComplianceService } from './compliance/compliance.service.js';
import { EmployeesController } from './employees/employees.controller.js';
import { EmployeesService } from './employees/employees.service.js';
import { EngineController } from './engine/engine.controller.js';
import { EngineService } from './engine/engine.service.js';
import { OperationsController } from './operations/operations.controller.js';
import { OperationsService } from './operations/operations.service.js';
import { PaymentsController } from './payments/payments.controller.js';
import { PaymentsService } from './payments/payments.service.js';
import { RegistrationsController } from './registrations/registrations.controller.js';
import { RegistrationsService } from './registrations/registrations.service.js';
import { ReturnsController } from './returns/returns.controller.js';
import { ReturnsService } from './returns/returns.service.js';
import { RulesController } from './rules/rules.controller.js';
import { RulesService } from './rules/rules.service.js';

@Module({
  imports: [],
  controllers: [
    AppController,
    AuthController,
    EngineController,
    RulesController,
    RegistrationsController,
    EmployeesController,
    ReturnsController,
    PaymentsController,
    ComplianceController,
    OperationsController,
  ],
  providers: [
    AppService,
    StorageService,
    AuditService,
    SessionAuthGuard,
    AuthService,
    EngineService,
    RulesService,
    RegistrationsService,
    EmployeesService,
    ReturnsService,
    PaymentsService,
    ComplianceService,
    OperationsService,
  ],
})
export class AppModule {}
