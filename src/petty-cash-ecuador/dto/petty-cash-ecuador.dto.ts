import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  AUDIT_ACTIONS,
  MAX_AMOUNT,
  PETTY_CASH_EC_MAX_FILES,
  VOUCHER_TYPES,
} from '../petty-cash-ecuador.constants';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const toBool = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';

export class CreatePettyCashEcuadorEntryDto {
  @Matches(DATE_ONLY, { message: 'entry_date must be YYYY-MM-DD' })
  entry_date: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  detail: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  credit?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  debit?: number;

  /** SALDO: campo libre (se guarda tal cual). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-MAX_AMOUNT)
  @Max(MAX_AMOUNT)
  balance?: number | null;

  @IsOptional()
  @IsIn(VOUCHER_TYPES as unknown as string[])
  voucher_type?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  voucher_number?: string | null;

  // 2026-12-09 Javier: Zoho Registration No. (opcional)
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  zoho_registration_number?: string | null;
}

export class UpdatePettyCashEcuadorEntryDto {
  /** Motivo del cambio — obligatorio (queda en la bitácora). */
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: 'entry_date must be YYYY-MM-DD' })
  entry_date?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  detail?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  credit?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  debit?: number;

  /** SALDO: campo libre (se guarda tal cual). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-MAX_AMOUNT)
  @Max(MAX_AMOUNT)
  balance?: number | null;

  @IsOptional()
  @IsIn(VOUCHER_TYPES as unknown as string[])
  voucher_type?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  voucher_number?: string | null;

  // 2026-12-09 Javier: Zoho Registration No. (opcional)
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  zoho_registration_number?: string | null;

  /** Lista COMPLETA de keys de S3 (máx 5). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PETTY_CASH_EC_MAX_FILES)
  @IsString({ each: true })
  attachments?: string[];
}

export class VoidPettyCashEcuadorEntryDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason: string;
}

export class FileViewLogDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  key: string;
}

export class QueryPettyCashEcuadorEntriesDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number = 15;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(100)
  search?: string;

  @IsOptional() @Matches(DATE_ONLY)
  from?: string;

  @IsOptional() @Matches(DATE_ONLY)
  to?: string;

  @IsOptional() @IsIn(VOUCHER_TYPES as unknown as string[])
  voucherType?: string;

  @IsOptional() @Transform(toBool)
  includeVoided?: boolean = false;

  /** Orden cronológico (default asc, como el Excel). */
  @IsOptional() @IsIn(['asc', 'desc'])
  order?: 'asc' | 'desc' = 'asc';
}

export class QueryPettyCashEcuadorAuditDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number = 25;

  @IsOptional() @IsUUID()
  entryId?: string;

  /** employee_number exacto o parte del nombre. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100)
  actor?: string;

  @IsOptional() @IsIn(AUDIT_ACTIONS as unknown as string[])
  action?: string;

  @IsOptional() @Matches(DATE_ONLY)
  from?: string;

  @IsOptional() @Matches(DATE_ONLY)
  to?: string;
}
