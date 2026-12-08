import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TimeOffRequest } from '../time_off_request/entities/time_off_request.entity';
import { TimeOffRequestModule } from '../time_off_request/time_off_request.module';
import { Employee } from 'src/employees/entities/employee.entity';
import { TorApproversService } from './tor-approvers.service';
import { TorAccessService } from './tor-access.service';
import { TimeOffV2Controller } from './time_off_v2.controller';
import { TimeOffV2Service } from './time_off_v2.service';
import { TorMasterEditController } from './tor-master-edit.controller';
import { TorMasterEditService } from './tor-master-edit.service';

/** [2026-11-19 | Javier] Flujo NUEVO del TOR (separado del módulo original `time_off_request`, que solo se importa para el Master Schedule y la lectura paginada). */
@Module({
  imports: [TypeOrmModule.forFeature([TimeOffRequest, Employee]), TimeOffRequestModule],
  controllers: [TimeOffV2Controller, TorMasterEditController],
  providers: [TimeOffV2Service, TorApproversService, TorAccessService, TorMasterEditService],
})
export class TimeOffV2Module { }
