// src/absence/enums.ts
import { ABSENCE_REASONS, AbsenceReason } from 'src/schedule_event/entities/register.enum';

/**
 * Los tipos de Absence son las razones del evento Absence del master schedule.
 * Se reexportan desde register.enum para que exista una sola fuente de verdad:
 * si mañana se agrega una razón allá, este módulo la hereda sin tocar nada.
 */
export { ABSENCE_REASONS, AbsenceReason };

export enum AbsenceTimeTypeEnum {
  Days = 'Days',
  Hours = 'Hours',
}

/**
 * No hay flujo de aprobación: la absence nace registrada.
 * Solo puede cancelarse.
 */
export enum AbsenceStatusEnum {
  Registered = 'Registered',
  Cancelled = 'Cancelled',
}

/**
 * Estado de la escritura en el master schedule.
 * El evento se guarda después de los correos y dentro de try/catch, así que
 * puede fallar sin tumbar la request. Este campo deja el fallo visible y
 * reintentable en vez de enterrarlo en un logger.warn.
 */
export enum EventSyncStatusEnum {
  Pending = 'Pending',
  Synced = 'Synced',
  Failed = 'Failed',
}
