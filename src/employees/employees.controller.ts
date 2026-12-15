import { Body, Controller, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { EmployeeRecord } from '../common/types.js';
import {
  getPtPayrollTemplateCsv,
  getPtPayrollTemplateXlsx,
} from '../payments/pt-statement-import.js';
import { EmployeesService } from './employees.service.js';

@Controller('employees')
@UseGuards(SessionAuthGuard)
export class EmployeesController {
  constructor(private readonly empService: EmployeesService) {}

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get()
  listEmployees(@Req() req: RequestWithAuth, @Query('unitId') unitId?: string) {
    return this.empService.listEmployees(req.auth!, unitId);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Post()
  createEmployee(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId?: string;
      empCode: string;
      name: string;
      email?: string;
      mobile?: string;
      gender: EmployeeRecord['gender'];
      pan: string;
      address?: string;
      designation?: string;
      department?: string;
      joiningDate: string;
      leavingDate?: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory?: string;
      exemptionDocRef?: string;
    },
  ) {
    return this.empService.createEmployee(req.auth!, body);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Patch(':id')
  updateEmployee(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body()
    body: Partial<{
      name: string;
      email: string;
      mobile: string;
      gender: EmployeeRecord['gender'];
      address: string;
      designation: string;
      department: string;
      joiningDate: string;
      leavingDate: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory: string;
      exemptionDocRef: string;
      status: 'ACTIVE' | 'INACTIVE';
      revisionNote: string;
    }>,
  ) {
    return this.empService.updateEmployee(req.auth!, id, body);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get('bulk-template')
  getBulkTemplate() {
    return {
      filename: 'employee_master_template.csv',
      csvText: this.empService.getEmployeeTemplateCsv(),
    };
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get('bulk-template.xlsx')
  getBulkTemplateXlsx(@Res() res: Response) {
    const buffer = this.empService.getEmployeeTemplateXlsx();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="employee_master_template.xlsx"',
    );
    res.send(buffer);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get('ptax-template')
  getPtPayrollTemplate() {
    return {
      filename: 'ptax_payroll_template.csv',
      csvText: getPtPayrollTemplateCsv(),
    };
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get('ptax-template.xlsx')
  getPtPayrollTemplateXlsx(@Res() res: Response) {
    const buffer = getPtPayrollTemplateXlsx();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="ptax_payroll_template.xlsx"',
    );
    res.send(buffer);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Post('bulk-preview')
  bulkPreview(
    @Req() req: RequestWithAuth,
    @Body() body: { unitId?: string; csvText?: string; fileBase64?: string },
  ) {
    return this.empService.previewBulkUpload(req.auth!, body);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Post('bulk-csv')
  bulkCsv(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId?: string;
      csvText?: string;
      fileBase64?: string;
      mode?: 'UPSERT' | 'ADD_NEW_ONLY' | 'UPDATE_EXISTING_ONLY';
    },
  ) {
    const unitId = body.unitId ?? req.auth!.user.unitId ?? '';
    return this.empService.bulkUploadCsv(
      req.auth!,
      unitId,
      body.csvText ?? '',
      body.fileBase64,
      body.mode ?? 'UPSERT',
    );
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get('monthly-pay')
  listMonthlyPay(
    @Req() req: RequestWithAuth,
    @Query('unitId') unitId: string,
    @Query('period') period?: string,
    @Query('employeeId') employeeId?: string,
  ) {
    return this.empService.listMonthlyPays(
      req.auth!,
      unitId || req.auth!.user.unitId || '',
      period,
      employeeId,
    );
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Post('monthly-pay')
  upsertMonthlyPay(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId: string;
      period: string;
      financialYear?: string;
      employeeId: string;
      payHeads?: Partial<EmployeeRecord['payHeads']>;
      lopDays: number;
      arrears: number;
      exemptionCode?: string;
      exemptionDocRef?: string;
      createOnly?: boolean;
    },
  ) {
    return this.empService.upsertMonthlyPay(req.auth!, body);
  }
}
