import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';

import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { PermissionGuard, RequirePermission } from '../common/guards/permission.guard';
import { PayrollInvoiceService } from './payroll-invoice.service';

/** Vista de Accounting: payrolls procesados y estado de su factura. Solo lectura/descarga. */
@Controller('payroll-invoices')
@UseGuards(HrJwtGuard, PermissionGuard)
@RequirePermission('workforce_payroll_invoices')
export class PayrollInvoicesController {
  constructor(private readonly service: PayrollInvoiceService) {}

  @Get()
  list(
    @Query('start_date') start_date?: string,
    @Query('end_date') end_date?: string,
    @Query('company') company?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.service.list({ start_date, end_date, company, status, search });
  }

  @Get(':id/url')
  url(@Param('id', new ParseUUIDPipe()) id: string, @Query('download') download?: string) {
    return this.service.urlForAccounting(id, download === '1');
  }
}
