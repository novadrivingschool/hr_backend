import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';

import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { QueryScheduleAuditDto } from './dto/query-schedule-audit.dto';
import { ScheduleAuditAccessGuard } from './schedule-audit-access.guard';
import { ScheduleAuditService } from './schedule-audit.service';

@Controller('schedule-audit')
@UseGuards(HrJwtGuard, ScheduleAuditAccessGuard)
export class ScheduleAuditController {
  constructor(private readonly auditService: ScheduleAuditService) {}

  /** Bitacora completa de eventos/turnos de un empleado, mas reciente primero. */
  @Get('employee/:employee_number')
  findByEmployee(@Param('employee_number') employeeNumber: string, @Query() query: QueryScheduleAuditDto) {
    return this.auditService.findByEmployee(employeeNumber, query);
  }
}
