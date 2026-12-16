import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';

import { CurrentUser, HrUser } from '../common/current-user';
import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { PayrollInvoiceService, RegisterInvoiceInput } from './payroll-invoice.service';
import { PayrollProcessedService } from './payroll-processed.service';

/**
 * My Payroll: SOLO JWT (sin payroll_total). El empleado se toma del token,
 * nunca de un parámetro, así que solo puede ver sus propios payrolls.
 */
@Controller('payroll-processed/me')
@UseGuards(HrJwtGuard)
export class MyPayrollController {
  constructor(
    private readonly service: PayrollProcessedService,
    private readonly invoices: PayrollInvoiceService,
  ) {}

  @Get()
  list(@CurrentUser() user: HrUser) {
    return this.service.listMine(user.employee_number);
  }

  // ── Factura del payroll (el archivo se sube a S3 desde el front; acá solo se registra) ──

  @Post(':id/invoice')
  registerInvoice(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RegisterInvoiceInput,
    @CurrentUser() user: HrUser,
  ) {
    return this.invoices.register(id, user.employee_number, body);
  }

  @Delete(':id/invoice')
  removeInvoice(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: HrUser) {
    return this.invoices.removeMine(id, user.employee_number);
  }

  @Get(':id/invoice/url')
  invoiceUrl(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('download') download: string | undefined,
    @CurrentUser() user: HrUser,
  ) {
    return this.invoices.urlMine(id, user.employee_number, download === '1');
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
