import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ScheduleAuditAccessGuard } from './schedule-audit-access.guard';
import { ScheduleAuditLog } from './schedule-audit-log.entity';
import { ScheduleAuditController } from './schedule-audit.controller';
import { ScheduleAuditService } from './schedule-audit.service';
import { ScheduleAuditSubscriber } from './schedule-audit.subscriber';

@Module({
  imports: [TypeOrmModule.forFeature([ScheduleAuditLog])],
  controllers: [ScheduleAuditController],
  providers: [ScheduleAuditService, ScheduleAuditSubscriber, ScheduleAuditAccessGuard],
})
export class ScheduleAuditModule {}
