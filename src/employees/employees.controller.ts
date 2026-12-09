import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { RequirePermission, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { EmployeeRecord } from '../common/types.js';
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
      gender: EmployeeRecord['gender'];
      pan: string;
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
      gender: EmployeeRecord['gender'];
      leavingDate: string;
      payHeads: EmployeeRecord['payHeads'];
      exemptionCategory: string;
      exemptionDocRef: string;
      status: 'ACTIVE' | 'INACTIVE';
    }>,
  ) {
    return this.empService.updateEmployee(req.auth!, id, body);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Post('bulk-csv')
  bulkCsv(
    @Req() req: RequestWithAuth,
    @Body() body: { unitId: string; csvText: string },
  ) {
    return this.empService.bulkUploadCsv(req.auth!, body.unitId, body.csvText);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P', 'V'])
  @Get('monthly-pay')
  listMonthlyPay(
    @Req() req: RequestWithAuth,
    @Query('unitId') unitId: string,
    @Query('period') period: string,
  ) {
    return this.empService.listMonthlyPays(req.auth!, unitId, period);
  }

  @RequirePermission('EMPLOYEE_MASTER', ['S', 'P'])
  @Post('monthly-pay')
  upsertMonthlyPay(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId: string;
      period: string;
      employeeId: string;
      lopDays: number;
      arrears: number;
      exemptionCode?: string;
      exemptionDocRef?: string;
    },
  ) {
    return this.empService.upsertMonthlyPay(req.auth!, body);
  }
}
