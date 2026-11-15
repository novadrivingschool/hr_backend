import {
  IsArray,
  IsNotEmpty,
  IsString,
  IsOptional,
  ValidateNested,
  IsNumber,
  IsUUID,
  IsEnum,
  IsIn,
  IsBoolean,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { RegisterEnum, ABSENCE_REASONS } from 'src/schedule_event/entities/register.enum';
import { CustomerEnum } from 'src/schedule_event/entities/customer.enum';

export class CreateFixedScheduleDto {
  @IsOptional()
  @IsNumber()
  id: number;

  @IsArray()
  weekdays: number[];

  @IsString()
  start: string;

  @IsString()
  end: string;

  @IsEnum(RegisterEnum)
  register: RegisterEnum;

  @IsArray()
  @IsString({ each: true })
  location: string[];

  @IsOptional()
  @IsString()
  services?: string;

  @IsOptional()
  @IsString()
  restrictions?: string;

  @IsOptional()
  @IsString()
  vehicle_drop?: string;

  @IsOptional()
  @IsBoolean()
  strict?: boolean;

  /** Si el turno descuenta lunch. Ver FixedSchedule.includes_lunch */
  @IsOptional()
  @IsBoolean()
  includes_lunch?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsString()
  start_date: string;

  @IsOptional()
  @IsString()
  end_date?: string | null;

  @IsOptional()
  @IsEnum(CustomerEnum)
  customer?: CustomerEnum;
}

export class CreateTimeOffRecoverySlotDto {
  @IsString()
  date: string;

  @IsString()
  start: string;

  @IsString()
  end: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  location?: string[];

  @IsOptional()
  @IsString()
  services?: string;

  @IsOptional()
  @IsString()
  restrictions?: string;

  @IsOptional()
  @IsString()
  vehicle_drop?: string;

  @IsOptional()
  @IsBoolean()
  strict?: boolean;

  /** Si el turno descuenta lunch. Ver FixedSchedule.includes_lunch */
  @IsOptional()
  @IsBoolean()
  includes_lunch?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class CreateScheduleEventDto {
  @IsOptional()
  @IsNumber()
  id: number;

  @IsString()
  date: string;

  @ValidateIf(o => o.register !== RegisterEnum.OFF)
  @IsString()
  start: string;

  @ValidateIf(o => o.register !== RegisterEnum.OFF)
  @IsString()
  end: string;

  @IsEnum(RegisterEnum)
  register: RegisterEnum;

  @IsArray()
  @IsString({ each: true })
  location: string[];

  @IsOptional()
  @IsString()
  services?: string;

  @IsOptional()
  @IsString()
  restrictions?: string;

  @IsOptional()
  @IsString()
  vehicle_drop?: string;

  @IsOptional()
  @IsUUID()
  uuid_tor: string | null;

  @IsOptional()
  @IsUUID()
  uuid_extra_hours: string | null;

  @IsOptional()
  @IsUUID()
  uuid_absence?: string | null;

  @IsOptional()
  @IsBoolean()
  strict?: boolean;

  /** Si el turno descuenta lunch. Ver FixedSchedule.includes_lunch */
  @IsOptional()
  @IsBoolean()
  includes_lunch?: boolean;

  @IsOptional()
  @IsBoolean()
  is_paid?: boolean;

  @IsOptional()
  @IsBoolean()
  will_make_up_hours?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateTimeOffRecoverySlotDto)
  make_up_schedule?: CreateTimeOffRecoverySlotDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  /** Tipo de absence: obligatorio (y del catálogo) cuando register = Absence. */
  @ValidateIf(o => o.register === RegisterEnum.ABSENCE)
  @IsIn(ABSENCE_REASONS as unknown as string[], {
    message: `reason must be one of: ${ABSENCE_REASONS.join(', ')}`,
  })
  reason?: string;

  @IsOptional()
  @IsEnum(CustomerEnum)
  customer?: CustomerEnum;
}

export class CreateEmployeeScheduleDto {
  @IsNotEmpty()
  @IsString()
  employee_number: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateFixedScheduleDto)
  fixed: CreateFixedScheduleDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateScheduleEventDto)
  events: CreateScheduleEventDto[];
}

export class CreateBulkScheduleDto {
  @IsNotEmpty()
  @IsArray()
  @IsString({ each: true })
  employee_numbers: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateFixedScheduleDto)
  fixed: CreateFixedScheduleDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateScheduleEventDto)
  events: CreateScheduleEventDto[];
}