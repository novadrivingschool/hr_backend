import { IsObject, IsOptional, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { DisciplinaryRecordPersonDto } from './create-disciplinary-record.dto';

/** Body opcional de DELETE /disciplinary-records/:id -- quién archivó el registro. */
export class SoftDeleteDisciplinaryRecordDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => DisciplinaryRecordPersonDto)
  deleted_by?: DisciplinaryRecordPersonDto;
}
