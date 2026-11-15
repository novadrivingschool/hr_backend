import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { AuditAction } from '../petty-cash-ecuador.constants';

/**
 * Bitácora append-only de Petty Cash Ecuador: quién, cuándo, qué, cómo (endpoint,
 * IP, user-agent), por qué (reason) y antes/después. Se escribe en la MISMA
 * transacción que el cambio y un trigger en la BD impide UPDATE/DELETE.
 * bigint viaja como string en el driver pg.
 */
@Entity('petty_cash_ecuador_audit_log')
@Index('idx_pcec_audit_entry', ['entry_id'])
@Index('idx_pcec_audit_created', ['created_at'])
export class PettyCashEcuadorAuditLog {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Column({ type: 'uuid', nullable: true })
  entry_id: string | null;

  @Column({ type: 'varchar', length: 20 })
  action: AuditAction;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  changed_fields: string[];

  @Column({ type: 'jsonb', nullable: true })
  before_data: Record<string, any> | null;

  @Column({ type: 'jsonb', nullable: true })
  after_data: Record<string, any> | null;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  actor_employee_number: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  actor_name: string | null;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  actor_roles: string[];

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  user_agent: string | null;

  /** "POST /petty-cash-ecuador/import/commit" */
  @Column({ type: 'varchar', length: 255, nullable: true })
  context: string | null;

  @Column({ type: 'uuid', nullable: true })
  request_id: string | null;

  @Column({ type: 'uuid', nullable: true })
  import_batch_id: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
