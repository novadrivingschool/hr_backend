import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';
import type {
  AcknowledgementStatus,
  Category,
  DocumentType,
  FollowUpStatus,
} from '../disciplinary-record.constants';

/**
 * Snapshot de una persona embebido en el registro — mismo criterio que
 * Review360Person / AgreementPerson: no se referencia por FK a Employee, se copia
 * el dato al crear/editar para que el histórico no cambie si el empleado cambia
 * de nombre/depto/posición después.
 */
export interface DisciplinaryRecordPerson {
  name: string;
  last_name: string;
  employee_number: string;
  nova_email: string;
}

export interface DisciplinaryRecordEmployee extends DisciplinaryRecordPerson {
  /** Informativos -- snapshot de posiciones/departamentos al momento de registrar. */
  multi_position: string[];
  multi_department: string[];
}

/**
 * Registro de RR.HH. de un proceso disciplinario de un empleado: EPN (Employee
 * Performance Notice), Coaching Session o Service Complaint (Queja de Servicio).
 * Solo registra el documento y su seguimiento: no ejecuta ninguna acción sobre el empleado.
 */
@Entity('disciplinary_records')
export class DisciplinaryRecord {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Empleado (snapshot) */
  @Column('jsonb')
  employee: DisciplinaryRecordEmployee;

  @Column({ type: 'varchar', length: 32 })
  document_type: DocumentType;

  /** Fecha en que ocurrió la situación (si aplica) */
  @Column({ type: 'date', nullable: true, default: null })
  incident_date: string | null;

  /** Fecha en que se entregó el EPN / se hizo el coaching / se atendió la queja */
  @Column({ type: 'date' })
  meeting_date: string;

  @Column({ type: 'varchar', length: 32 })
  category: Category;

  @Column({ type: 'text' })
  description: string;

  /** Acciones acordadas, metas de mejora y expectativas */
  @Column({ type: 'text', nullable: true, default: null })
  action_plan: string | null;

  @Column({ type: 'boolean' })
  follow_up_required: boolean;

  /** Obligatoria si follow_up_required; NULL si no se requiere seguimiento */
  @Column({ type: 'date', nullable: true, default: null })
  follow_up_date: string | null;

  /** Obligatorio si follow_up_required; NULL si no se requiere seguimiento */
  @Column({ type: 'varchar', length: 16, nullable: true, default: null })
  follow_up_status: FollowUpStatus | null;

  @Column({ type: 'varchar', length: 32 })
  acknowledgement_status: AcknowledgementStatus;

  /** Notas para RR.HH. — opcional */
  @Column({ type: 'text', nullable: true, default: null })
  notes: string | null;

  /** Keys de S3 (`disciplinary-records/<id>/<uuid>.<ext>`), máx 5 */
  @Column('jsonb', { default: () => "'[]'" })
  attachments: string[];

  /** Quién registró (localStorage data_employee en el front) */
  @Column('jsonb', { nullable: true, default: null })
  created_by: DisciplinaryRecordPerson | null;

  @CreateDateColumn({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;

  /** Soft delete -- registro de RR.HH., nunca se borra físicamente. */
  @Column({ type: 'timestamptz', nullable: true, default: null })
  deletedAt: Date | null;

  @Column('jsonb', { nullable: true, default: null })
  deletedBy: DisciplinaryRecordPerson | null;
}
