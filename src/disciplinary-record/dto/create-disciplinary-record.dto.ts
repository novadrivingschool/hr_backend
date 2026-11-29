import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEmail,
  IsDateString,
  IsObject,
  IsArray,
  IsBoolean,
  IsIn,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  ACKNOWLEDGEMENT_STATUSES,
  AcknowledgementStatus,
  CATEGORIES,
  Category,
  DOCUMENT_TYPES,
  DocumentType,
  FOLLOW_UP_STATUSES,
  FollowUpStatus,
} from '../disciplinary-record.constants';

export class DisciplinaryRecordPersonDto {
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

export class DisciplinaryRecordEmployeeDto extends DisciplinaryRecordPersonDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  multi_position?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  multi_department?: string[];
}

export class CreateDisciplinaryRecordDto {
  @IsObject()
  @ValidateNested()
  @Type(() => DisciplinaryRecordEmployeeDto)
  employee: DisciplinaryRecordEmployeeDto;

  @IsIn(DOCUMENT_TYPES as readonly string[])
  document_type: DocumentType;

  @IsOptional()
  @IsDateString()
  incident_date?: string | null;

  @IsDateString()
  @IsNotEmpty()
  meeting_date: string;

  @IsIn(CATEGORIES as readonly string[])
  category: Category;

  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  description: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  action_plan?: string | null;

  @IsBoolean()
  follow_up_required: boolean;

  /** Obligatoria si follow_up_required (se valida en el service). */
  @IsOptional()
  @IsDateString()
  follow_up_date?: string | null;

  /** Obligatorio si follow_up_required (se valida en el service). */
  @IsOptional()
  @IsIn(FOLLOW_UP_STATUSES as readonly string[])
  follow_up_status?: FollowUpStatus | null;

  @IsIn(ACKNOWLEDGEMENT_STATUSES as readonly string[])
  acknowledgement_status: AcknowledgementStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => DisciplinaryRecordPersonDto)
  created_by?: DisciplinaryRecordPersonDto;
}
