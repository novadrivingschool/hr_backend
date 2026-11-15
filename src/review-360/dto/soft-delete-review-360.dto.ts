import { IsObject, IsOptional, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Review360PersonDto } from './create-review-360.dto';

/** Body opcional de DELETE /reviews-360/:id -- quién archivó el registro. */
export class SoftDeleteReview360Dto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => Review360PersonDto)
  deleted_by?: Review360PersonDto;
}
