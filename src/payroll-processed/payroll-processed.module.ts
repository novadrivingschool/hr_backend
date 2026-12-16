import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Employee } from '../employees/entities/employee.entity';
import { PayrollProcessed } from './entities/payroll-processed.entity';
import { MyPayrollController } from './my-payroll.controller';
import { PayrollInvoiceService } from './payroll-invoice.service';
import { PayrollInvoicesController } from './payroll-invoices.controller';
import { PayrollProcessedController } from './payroll-processed.controller';
import { PayrollProcessedService } from './payroll-processed.service';

@Module({
  imports: [TypeOrmModule.forFeature([PayrollProcessed, Employee])],
  controllers: [PayrollProcessedController, MyPayrollController, PayrollInvoicesController],
  providers: [PayrollProcessedService, PayrollInvoiceService],
})
export class PayrollProcessedModule {}
