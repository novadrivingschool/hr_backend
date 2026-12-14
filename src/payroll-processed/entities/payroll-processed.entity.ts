import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Marca "payroll procesado" por empleado + empresa + rango de fechas (inclusivo).
 * Un registro activo (reverted_at IS NULL) bloquea que el mismo empleado/empresa
 * vuelva a procesarse en un rango que se solape. Revertir NO borra: conserva
 * auditoría (quién, cuándo, motivo).
 */
@Entity('payroll_processed')
@Index('idx_payroll_processed_lookup', ['company', 'employee_number', 'start_date', 'end_date'])
export class PayrollProcessed {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** NOVA | VOUT | INSTRUCTOR */
  @Column({ type: 'varchar', length: 20 })
  company: string;

  @Column({ type: 'varchar', length: 50 })
  employee_number: string;

  @Column({ type: 'date' })
  start_date: string;

  @Column({ type: 'date' })
  end_date: string;

  @Column({ type: 'varchar', length: 50 })
  processed_by_employee_number: string;

  @Column({ type: 'varchar', length: 200 })
  processed_by_name: string;

  @CreateDateColumn({ type: 'timestamptz' })
  processed_at: Date;

  @Column({ type: 'timestamptz', nullable: true })
  reverted_at: Date | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  reverted_by_employee_number: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  reverted_by_name: string | null;

  @Column({ type: 'text', nullable: true })
  revert_reason: string | null;

  /**
   * PDF del payroll (el mismo que revisó quien procesó) cifrado con AES-256-GCM
   * (ver payroll-snapshot-crypto.ts). `select: false`: nunca viaja en listados;
   * se pide explícito con addSelect. Se borra al revertir.
   */
  @Column({ type: 'bytea', nullable: true, select: false })
  pdf_encrypted: Buffer | null;

  /** Nombre completo tal como viene de la fuente del payroll (V-Out usa su propia BD). */
  @Column({ type: 'varchar', length: 200, nullable: true })
  employee_name: string | null;

  /**
   * employee_number de NOVA ONE (el del JWT) que puede ver este payroll en My Payroll.
   * NOVA/INSTRUCTOR: = employee_number. VOUT: V-Out tiene otra BD y otro número, así que
   * se resuelve UNA vez al procesar por nombre completo; queda NULL si no hay match único.
   */
  @Index('idx_payroll_processed_linked')
  @Column({ type: 'varchar', length: 50, nullable: true })
  linked_employee_number: string | null;
}
