import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from '../employees/entities/employee.entity';
import { TimeOffRequest } from '../time_off_request/entities/time_off_request.entity';
import { Absence } from '../absence/entities/absence.entity';
import { DisciplinaryRecord } from '../disciplinary-record/entities/disciplinary-record.entity';
import { Review360 } from '../review-360/entities/review-360.entity';
import { EmployeeFileController } from './employee-file.controller';
import { EmployeeFileService } from './employee-file.service';

/**
 * [2026-12-03 | Javier] HR → Employee File: PDF del expediente de un empleado, generado en el backend.
 * Solo lectura; no tiene tablas propias.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Employee, TimeOffRequest, Absence, DisciplinaryRecord, Review360])],
  controllers: [EmployeeFileController],
  providers: [EmployeeFileService],
})
export class EmployeeFileModule {}
