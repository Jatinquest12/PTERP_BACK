import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthPersistenceService } from './auth/auth-persistence.service.js';
import { AuthService } from './auth/auth.service.js';
import {
  AUTH_OTP_PROVIDER,
  SimulatedOtpProvider,
  UnconfiguredOtpProvider,
  type OtpProvider,
} from './auth/otp-provider.js';
import { isSimulationEnabled } from './common/runtime-config.js';
import { AuditService } from './common/audit.service.js';
import { SessionAuthGuard } from './common/auth.guard.js';
import { StorageService } from './common/storage.service.js';
import { AuditPersistenceService } from './database/audit-persistence.service.js';
import { ComplianceController } from './compliance/compliance.controller.js';
import { ComplianceService } from './compliance/compliance.service.js';
import { DatabaseModule } from './database/database.module.js';
import { GidcMasterPersistenceService } from './database/gidc-master-persistence.service.js';
import { UnitLedgerPersistenceService } from './database/unit-ledger-persistence.service.js';
import { WorkflowPersistenceService } from './database/workflow-persistence.service.js';
import { EmployeesController } from './employees/employees.controller.js';
import { EmployeePersistenceService } from './employees/employee-persistence.service.js';
import { EmployeesService } from './employees/employees.service.js';
import { EngineController } from './engine/engine.controller.js';
import { EngineService } from './engine/engine.service.js';
import { OperationsController } from './operations/operations.controller.js';
import { OperationsService } from './operations/operations.service.js';
import { DocumentMalwareScannerService } from './operations/document-malware-scanner.service.js';
import { VaultFileStorageService } from './operations/vault-file-storage.service.js';
import { PaymentsController } from './payments/payments.controller.js';
import { PaymentsService } from './payments/payments.service.js';
import { PtPaymentPersistenceService } from './payments/pt-payment-persistence.service.js';
import { SimulatedPtPaymentGateway } from './payments/pt-payment-gateway.js';
import { PtReceiptPdfService } from './payments/pt-receipt-pdf.service.js';
import { RegistrationsController } from './registrations/registrations.controller.js';
import { RegistrationPersistenceService } from './registrations/registration-persistence.service.js';
import { RegistrationsService } from './registrations/registrations.service.js';
import { ReturnsController } from './returns/returns.controller.js';
import { ReturnsService } from './returns/returns.service.js';
import { HrSubmissionsController } from './returns/hr-submissions.controller.js';
import { HrSubmissionsService } from './returns/hr-submissions.service.js';
import { RulesController } from './rules/rules.controller.js';
import { RulePersistenceService } from './rules/rule-persistence.service.js';
import { RulesService } from './rules/rules.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true }),
    DatabaseModule.register(),
  ],
  controllers: [
    AppController,
    AuthController,
    EngineController,
    RulesController,
    RegistrationsController,
    EmployeesController,
    ReturnsController,
    HrSubmissionsController,
    PaymentsController,
    ComplianceController,
    OperationsController,
  ],
  providers: [
    AppService,
    StorageService,
    AuditService,
    SessionAuthGuard,
    {
      provide: AUTH_OTP_PROVIDER,
      useFactory: (): OtpProvider =>
        isSimulationEnabled()
          ? new SimulatedOtpProvider()
          : new UnconfiguredOtpProvider(),
    },
    {
      provide: AuthService,
      useFactory: (...dependencies: unknown[]) => {
        if (process.env.NODE_ENV === 'production') {
          return new AuthService(
            undefined,
            dependencies[0] as AuditService,
            dependencies[1] as AuthPersistenceService,
            dependencies[2] as OtpProvider,
          );
        }
        return new AuthService(
          dependencies[0] as StorageService,
          dependencies[1] as AuditService,
          dependencies[2] as AuthPersistenceService,
          dependencies[3] as OtpProvider,
        );
      },
      inject:
        process.env.NODE_ENV === 'production'
          ? [AuditService, AuthPersistenceService, AUTH_OTP_PROVIDER]
          : [
              StorageService,
              AuditService,
              AuthPersistenceService,
              AUTH_OTP_PROVIDER,
            ],
    },
    AuthPersistenceService,
    EmployeePersistenceService,
    RegistrationPersistenceService,
    GidcMasterPersistenceService,
    UnitLedgerPersistenceService,
    WorkflowPersistenceService,
    RulePersistenceService,
    AuditPersistenceService,
    EngineService,
    RulesService,
    RegistrationsService,
    EmployeesService,
    ReturnsService,
    HrSubmissionsService,
    PaymentsService,
    PtPaymentPersistenceService,
    SimulatedPtPaymentGateway,
    PtReceiptPdfService,
    ComplianceService,
    OperationsService,
    DocumentMalwareScannerService,
    VaultFileStorageService,
  ],
})
export class AppModule {}
