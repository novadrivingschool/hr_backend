import { EmployeeSchedule } from 'src/employee_schedule/entities/employee_schedule.entity';
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { RegisterEnum } from './register.enum';
import { CustomerEnum } from './customer.enum';

type MakeUpScheduleItem = {
  date: string;
  start: string;
  end: string;
  location: string[];
  strict: boolean;
  notes?: string | null;
};

export type ApprovalRecord = {
  approved_by: string;
  employee_number: string;
  approved_at: string;
};

@Entity('schedule_event')
export class ScheduleEvent {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'enum', enum: RegisterEnum, enumName: 'schedule_event_register' })
  register: RegisterEnum;

  @Column({ type: 'date' })
  date: string;

  @Column({ type: 'timestamp', nullable: true, default: null })
  start: string | null;

  @Column({ type: 'timestamp', nullable: true, default: null })
  end: string | null;

  @ManyToOne(() => EmployeeSchedule, schedule => schedule.events, { onDelete: 'CASCADE' })
  schedule: EmployeeSchedule;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  location: string[];

  @Column({ type: 'varchar', nullable: true, default: null })
  services: string | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  restrictions: string | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  vehicle_drop: string | null;

  @Column({ type: 'uuid', nullable: true, default: null })
  uuid_tor: string | null;

  @Column({ type: 'uuid', nullable: true, default: null })
  uuid_extra_hours: string | null;

  /**
   * Solo Extra Hours: fecha en que se pagan (la define Accounting al marcar Processed).
   * El evento sigue en `date` (cuando se trabajó); payroll/grid usan esta fecha para
   * decidir el período de pago. NULL = se paga en `date`.
   */
  @Column({ type: 'date', nullable: true, default: null })
  effective_date: string | null;

  /** Enlaza el evento de Absence con el Absence Request que lo originó. */
  @Column({ type: 'uuid', nullable: true, default: null })
  uuid_absence: string | null;

  @Column({ type: 'boolean', default: false })
  strict: boolean;

  /**
   * Indica si a este turno se le descuenta lunch.
   * false = no descuenta nada aunque exista un evento Lunch en el rango.
   * Default false para no alterar el histórico existente.
   */
  @Column({ type: 'boolean', default: false })
  includes_lunch: boolean;

  @Column({ type: 'boolean', nullable: true, default: null })
  is_paid: boolean | null;

  @Column({ type: 'boolean', nullable: true, default: null })
  will_make_up_hours: boolean | null;

  @Column({ type: 'jsonb', nullable: true, default: null })
  make_up_schedule: MakeUpScheduleItem[] | null;

  @CreateDateColumn({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updated_at: Date;

  @Column({ type: 'text', nullable: true, default: null })
  notes: string | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  reason: string | null;

  @Column({ type: 'jsonb', nullable: true, default: null })
  approval_1: ApprovalRecord | null;

  @Column({ type: 'jsonb', nullable: true, default: null })
  approval_2: ApprovalRecord | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  customer: CustomerEnum | null;
}