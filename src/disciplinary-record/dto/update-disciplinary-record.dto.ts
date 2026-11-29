import { PartialType } from '@nestjs/mapped-types';
import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';
import { CreateDisciplinaryRecordDto } from './create-disciplinary-record.dto';

export class UpdateDisciplinaryRecordDto extends PartialType(CreateDisciplinaryRecordDto) {
  /**
   * Reemplaza el array completo de keys de S3 (máx 5). El front sube primero a
   * /disciplinary-records/files/upload (aws_services_backend) y luego manda aquí el array
   * final. El service valida que cada key pertenezca a este registro
   * (`disciplinary-records/<id>/...`).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(512, { each: true })
  attachments?: string[];
}
