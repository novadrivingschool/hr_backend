import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Snapshot de una persona embebido en el registro — mismo criterio que
 * AgreementPerson: no se referencia por FK a Employee, se copia el dato al
 * crear/editar para que el histórico no cambie si el empleado cambia de
 * nombre/depto/posición después.
 */
export interface Review360Person {
  name: string;
  last_name: string;
  employee_number: string;
  nova_email: string;
}

export interface Review360Employee extends Review360Person {
  /** Informativos -- snapshot de posiciones/departamentos al momento de registrar el 360. */
  multi_position: string[];
  multi_department: string[];
}

/** numeric(10,2) llega como string desde pg; se expone siempre como number|null. */
const numericTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value === null || value === undefined ? null : Number(value)),
};

/**
 * Evaluación 360 (revisión anual de desempeño) de un empleado.
 * Solo se registra el resultado: los archivos firmados/escaneados + el periodo
 * evaluado + (opcional) el nuevo rate y su fecha efectiva. No ejecuta ningún
 * cambio de rate en el empleado.
 */
@Entity('reviews_360')
export class Review360 {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Empleado evaluado (snapshot) */
  @Column('jsonb')
  employee: Review360Employee;

  /** Inicio del periodo evaluado */
  @Column({ type: 'date' })
  period_start: string;

  /** Fin del periodo evaluado */
  @Column({ type: 'date' })
  period_end: string;

  /** Keys de S3 de los archivos del 360 (`reviews-360/<id>/<uuid>.<ext>`), máx 5 */
  @Column('jsonb', { default: () => "'[]'" })
  attachments: string[];

  /** Nuevo rate resultante del 360 — opcional. Va junto con new_rate_effective_date. */
  @Column({ type: 'numeric', precision: 10, scale: 2, nullable: true, default: null, transformer: numericTransformer })
  new_rate: number | null;

  /** Fecha en que el nuevo rate entra en vigor — opcional. Va junto con new_rate. */
  @Column({ type: 'date', nullable: true, default: null })
  new_rate_effective_date: string | null;

  /** Notas libres sobre el 360 — opcional */
  @Column({ type: 'text', nullable: true, default: null })
  notes: string | null;

  /** Quién registró el 360 (localStorage data_employee en el front) */
  @Column('jsonb', { nullable: true, default: null })
  created_by: Review360Person | null;

  @CreateDateColumn({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;

  /** Soft delete -- registro de RR.HH., nunca se borra físicamente. */
  @Column({ type: 'timestamptz', nullable: true, default: null })
  deletedAt: Date | null;

  @Column('jsonb', { nullable: true, default: null })
  deletedBy: Review360Person | null;
}
