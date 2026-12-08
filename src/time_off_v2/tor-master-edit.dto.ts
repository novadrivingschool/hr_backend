import { IsBoolean, IsOptional, Matches } from 'class-validator';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/;

/**
 * Master Edit TOR: SOLO fechas y horas. Todo lo demás (estado, aprobaciones, comentarios, pago, recuperación,
 * tipo, empleado) no es editable aquí. El tipo (Days/Hours) tampoco cambia: se editan los campos del tipo que ya tiene.
 * Con `forbidNonWhitelisted` global, cualquier otro campo responde 400.
 */
export class MasterEditTorDto {
  /** Days */
  @IsOptional()
  @Matches(DATE_RE, { message: 'startDate must be YYYY-MM-DD' })
  startDate?: string;

  @IsOptional()
  @Matches(DATE_RE, { message: 'endDate must be YYYY-MM-DD' })
  endDate?: string;

  /** Hours */
  @IsOptional()
  @Matches(DATE_RE, { message: 'hourDate must be YYYY-MM-DD' })
  hourDate?: string;

  @IsOptional()
  @Matches(TIME_RE, { message: 'startTime must be HH:mm' })
  startTime?: string;

  @IsOptional()
  @Matches(TIME_RE, { message: 'endTime must be HH:mm' })
  endTime?: string;
}
