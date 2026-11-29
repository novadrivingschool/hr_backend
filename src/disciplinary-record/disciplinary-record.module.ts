import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DisciplinaryRecordService } from './disciplinary-record.service';
import { DisciplinaryRecordController } from './disciplinary-record.controller';
import { DisciplinaryRecord } from './entities/disciplinary-record.entity';

@Module({
  controllers: [DisciplinaryRecordController],
  providers: [DisciplinaryRecordService],
  imports: [TypeOrmModule.forFeature([DisciplinaryRecord])],
})
export class DisciplinaryRecordModule {}
