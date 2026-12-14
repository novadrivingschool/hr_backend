import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';

import { CurrentUser, HrUser } from '../common/current-user';
import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { PermissionGuard, RequirePermission } from '../common/guards/permission.guard';
import { PayrollProcessedService, ProcessPayrollInput } from './payroll-processed.service';

@Controller('payroll-processed')
@UseGuards(HrJwtGuard, PermissionGuard)
@RequirePermission('payroll_total')
export class PayrollProcessedController {
  constructor(private readonly service: PayrollProcessedService) {}

  /** Registros activos que se solapan con el rango (para pintar el estado en la tabla). */
  @Get()
  list(
    @Query('company') company: string,
    @Query('start_date') start_date: string,
    @Query('end_date') end_date: string,
  ) {
    return this.service.list(company, start_date, end_date);
  }

  @Post()
  process(@Body() body: ProcessPayrollInput, @CurrentUser() user: HrUser) {
    return this.service.process(body, user);
  }

  @Post(':id/revert')
  revert(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body('reason') reason: string,
    @CurrentUser() user: HrUser,
  ) {
    return this.service.revert(id, reason, user);
  }
}
