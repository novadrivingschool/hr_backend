import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type ScheduleAuditEntityType = 'schedule_event' | 'fixed_schedule';

export type ScheduleAuditAction = 'CREATE' | 'UPDATE' | 'DELETE' | 'APPROVE' | 'UNAPPROVE';

/**
 * Bitacora append-only de todo cambio sobre el Master Schedule
 * (schedule_event y fixed_schedule). La escribe ScheduleAuditSubscriber dentro
 * de la MISMA transaccion que el cambio, asi que un rollback tambien revierte
 * su registro. Un trigger en la BD impide UPDATE/DELETE sobre esta tabla.
 *
 * bigint viaja como string en el driver pg; lo exponemos como string.
 */
@Entity('schedule_audit_log')
@Index('idx_schedule_audit_employee_created', ['employee_number', 'created_at'])
@Index('idx_schedule_audit_entity', ['entity_type', 'entity_id'])
@Index('idx_schedule_audit_request', ['request_id'])
export class ScheduleAuditLog {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Column({ type: 'varchar', length: 30 })
  entity_type: ScheduleAuditEntityType;

  @Column({ type: 'int' })
  entity_id: number;

  /** Empleado dueno del horario afectado (employee_schedule.employee_number). */
  @Column({ type: 'varchar', length: 50, nullable: true })
  employee_number: string | null;

  @Column({ type: 'varchar', length: 20 })
  action: ScheduleAuditAction;

  /** Tipo de evento/turno (Work Shift, Time Off Request, ...). Para filtrar/mostrar. */
  @Column({ type: 'varchar', length: 100, nullable: true })
  register: string | null;

  /** Fecha del evento (schedule_event.date) o inicio de vigencia (fixed_schedule.start_date). */
  @Column({ type: 'date', nullable: true })
  event_date: string | null;

  /** Solo en UPDATE/APPROVE/UNAPPROVE: nombres de las columnas que cambiaron. */
  @Column({ type: 'jsonb', default: () => "'[]'" })
  changed_fields: string[];

  /** Estado completo antes del cambio (UPDATE, DELETE). */
  @Column({ type: 'jsonb', nullable: true })
  // any (no unknown): TypeORM's QueryDeepPartialEntity no acepta Record<string, unknown> en insert().
  before_data: Record<string, any> | null;

  /** Estado completo despues del cambio (CREATE, UPDATE). */
  @Column({ type: 'jsonb', nullable: true })
  after_data: Record<string, any> | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  actor_employee_number: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  actor_name: string | null;

  /** "POST /employee-schedule/bulk", "DELETE /employee-schedule/events/12", ... */
  @Column({ type: 'varchar', length: 255, nullable: true })
  context: string | null;

  /** Agrupa todas las filas generadas por un mismo request HTTP (p.ej. carga masiva). */
  @Column({ type: 'uuid', nullable: true })
  request_id: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
