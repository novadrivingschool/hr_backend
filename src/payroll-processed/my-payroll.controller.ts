import { Controller, Get, Param, ParseUUIDPipe, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';

import { CurrentUser, HrUser } from '../common/current-user';
import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { PayrollProcessedService } from './payroll-processed.service';

/**
 * My Payroll: SOLO JWT (sin payroll_total). El empleado se toma del token,
 * nunca de un parámetro, así que solo puede ver sus propios payrolls.
 */
@Controller('payroll-processed/me')
@UseGuards(HrJwtGuard)
export class MyPayrollController {
  constructor(private readonly service: PayrollProcessedService) {}

  @Get()
  list(@CurrentUser() user: HrUser) {
    return this.service.listMine(user.employee_number);
  }

  @Get(':id/pdf')
  async pdf(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: HrUser,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.service.getMyPdf(id, user.employee_number);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  }
}
