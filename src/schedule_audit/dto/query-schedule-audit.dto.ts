import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export const AUDIT_ACTIONS = ['CREATE', 'UPDATE', 'DELETE', 'APPROVE', 'UNAPPROVE'] as const;
export const AUDIT_ENTITY_TYPES = ['schedule_event', 'fixed_schedule'] as const;

export class QueryScheduleAuditDto {
  /** YYYY-MM-DD, inclusive, zona America/Chicago. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  /** YYYY-MM-DD, inclusive, zona America/Chicago. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsIn(AUDIT_ACTIONS)
  action?: (typeof AUDIT_ACTIONS)[number];

  @IsOptional()
  @IsIn(AUDIT_ENTITY_TYPES)
  entity_type?: (typeof AUDIT_ENTITY_TYPES)[number];

  /** Historial de un evento/turno concreto. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  entity_id?: number;

  /** employee_number o parte del nombre de quien hizo el cambio. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  actor?: string;

  /** Tipo de evento: Work Shift, Time Off Request, ... */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  register?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
