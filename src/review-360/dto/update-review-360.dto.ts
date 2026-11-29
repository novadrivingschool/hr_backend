import { PartialType } from '@nestjs/mapped-types';
import { ArrayMaxSize, IsArray, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { CreateReview360Dto, Review360PersonDto } from './create-review-360.dto';

export class UpdateReview360Dto extends PartialType(CreateReview360Dto) {
  /**
   * Reemplaza el array completo de keys de S3 (máx 5). El front sube primero a
   * /reviews-360/files/upload (aws_services_backend) y luego manda aquí el array
   * final. El service valida que cada key pertenezca a este registro
   * (`reviews-360/<id>/...`).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(512, { each: true })
  attachments?: string[];

  /**
   * Quién edita (localStorage data_employee en el front). No se guarda: solo se usa para no avisarle a
   * esa persona y para el «registrado por» del aviso cuando el rate se agrega o cambia.
   */
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => Review360PersonDto)
  updated_by?: Review360PersonDto;
}
