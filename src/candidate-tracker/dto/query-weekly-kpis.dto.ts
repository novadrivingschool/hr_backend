import { OmitType } from '@nestjs/mapped-types';
import { IsOptional, IsString, Matches } from 'class-validator';
import { QueryCandidateTrackerDto } from './query-candidate-tracker.dto';

/**
 * Mismos filtros que la tabla (status, result, candidateStatus, source,
 * recruiter, department, location, country, rangos de fecha, search) menos la
 * paginacion. `dateFrom`/`dateTo` (fecha de registro) se mandan JUNTOS: en ese
 * caso la cohorte es ese rango y `weekStart` se ignora.
 */
export class QueryWeeklyKpisDto extends OmitType(QueryCandidateTrackerDto, ['page', 'limit'] as const) {
  /** Cualquier fecha dentro de la semana deseada (YYYY-MM-DD). El service
   * calcula el lunes de esa semana como inicio. Si se omite, usa la semana
   * actual (hoy). */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'weekStart debe tener el formato YYYY-MM-DD',
  })
  weekStart?: string;
}
