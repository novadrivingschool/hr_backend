import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { EntrySource, EntryStatus, VoucherType } from '../petty-cash-ecuador.constants';

/** Snapshot de una persona (quién registró / anuló) — mismo criterio que Review360Person. */
export interface PettyCashEcuadorPerson {
  name: string;
  last_name: string;
  employee_number: string;
  nova_email?: string;
}

/** numeric(12,2) llega como string desde pg; se expone siempre como number. */
const numericTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value === null || value === undefined ? value : Number(value)),
};

/**
 * Movimiento de la caja chica de Ecuador. Nunca se borra físicamente: se anula
 * (status = VOIDED + motivo). El saldo NO se guarda: se calcula en consulta
 * (ver PettyCashEcuadorService.findAll).
 */
@Entity('petty_cash_ecuador_entries')
@Index('IDX_pcec_entries_date_seq', ['entry_date', 'seq'])
export class PettyCashEcuadorEntry {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * Orden de inserción (bigserial en BD). Desempata movimientos de la misma
   * fecha de forma estable (createdAt no sirve: todas las filas de un import
   * comparten el timestamp de la transacción). Solo lectura desde TypeORM.
   */
  @Column({ type: 'bigint', insert: false, update: false, select: false })
  seq: string;

  @Column({ type: 'date' })
  entry_date: string;

  @Column({ type: 'varchar', length: 500 })
  detail: string;

  @Column({ type: 'numeric', precision: 12, scale: 2, default: 0, transformer: numericTransformer })
  credit: number;

  @Column({ type: 'numeric', precision: 12, scale: 2, default: 0, transformer: numericTransformer })
  debit: number;

  /** SALDO: campo libre, se guarda tal cual lo escribe el usuario / viene del Excel. No se calcula. */
  @Column({ type: 'numeric', precision: 12, scale: 2, nullable: true, default: null, transformer: numericTransformer })
  balance: number | null;

  @Column({ type: 'varchar', length: 30, nullable: true, default: null })
  voucher_type: VoucherType | null;

  @Column({ type: 'varchar', length: 50, nullable: true, default: null })
  voucher_number: string | null;

  // 2026-12-09 Javier: Zoho Registration No. (opcional)
  @Column({ type: 'varchar', length: 50, nullable: true, default: null })
  zoho_registration_number: string | null;

  /** Keys de S3 (`petty-cash-ecuador/<entryId>/<uuid>.<ext>`), máx 5. */
  @Column('jsonb', { default: () => "'[]'" })
  attachments: string[];

  @Column({ type: 'varchar', length: 10, default: 'ACTIVE' })
  status: EntryStatus;

  @Column({ type: 'timestamptz', nullable: true, default: null })
  voided_at: Date | null;

  @Column('jsonb', { nullable: true, default: null })
  voided_by: PettyCashEcuadorPerson | null;

  @Column({ type: 'text', nullable: true, default: null })
  void_reason: string | null;

  @Column({ type: 'varchar', length: 10, default: 'MANUAL' })
  source: EntrySource;

  @Column({ type: 'uuid', nullable: true, default: null })
  import_batch_id: string | null;

  @Column('jsonb', { nullable: true, default: null })
  created_by: PettyCashEcuadorPerson | null;

  @CreateDateColumn({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;
}
