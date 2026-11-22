import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEmail,
  IsDateString,
  IsObject,
  IsArray,
  MaxLength,
  IsNumber,
  Min,
  Max,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class Review360PersonDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  last_name: string;

  @IsString()
  @IsNotEmpty()
  employee_number: string;

  @IsEmail()
  @IsNotEmpty()
  nova_email: string;
}

export class Review360EmployeeDto extends Review360PersonDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  multi_position?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  multi_department?: string[];
}

export class CreateReview360Dto {
  @IsObject()
  @ValidateNested()
  @Type(() => Review360EmployeeDto)
  employee: Review360EmployeeDto;

  @IsDateString()
  @IsNotEmpty()
  period_start: string;

  @IsDateString()
  @IsNotEmpty()
  period_end: string;

  /** numeric(10,2): máx 99,999,999.99 */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  new_rate?: number | null;

  /** Obligatoria si hay new_rate (y viceversa) — se valida en el service. */
  @IsOptional()
  @IsDateString()
  new_rate_effective_date?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => Review360PersonDto)
  created_by?: Review360PersonDto;
}
