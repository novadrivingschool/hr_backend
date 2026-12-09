import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Workbook } from 'exceljs';
import { DataSource, EntityManager } from 'typeorm';

import { HrUser } from '../common/current-user';
import {
  CreatePettyCashEcuadorEntryDto,
  QueryPettyCashEcuadorAuditDto,
  QueryPettyCashEcuadorEntriesDto,
  UpdatePettyCashEcuadorEntryDto,
} from './dto/petty-cash-ecuador.dto';
import { PettyCashEcuadorAuditLog } from './entities/petty-cash-ecuador-audit-log.entity';
import { PettyCashEcuadorEntry, PettyCashEcuadorPerson } from './entities/petty-cash-ecuador-entry.entity';
import {
  AuditAction,
  IMPORT_MAX_BYTES,
  INVOICE_NUMBER_REGEX,
  PETTY_CASH_EC_MAX_FILES,
  PETTY_CASH_EC_S3_ROOT,
  VOUCHER_TYPE_LABELS,
  VoucherType,
} from './petty-cash-ecuador.constants';
import { ImportFileError, ParsedImportRow, parseWorkbookBuffer } from './petty-cash-ecuador-excel.parser';

// ── Contexto de auditoría ─────────────────────────────────────────────────────

export interface AuditCtx {
  actor: HrUser;
  ip: string | null;
  userAgent: string | null;
  /** "POST /petty-cash-ecuador/import/commit" */
  context: string;
  requestId: string;
}

export function buildAuditCtx(req: any, actor: HrUser): AuditCtx {
  const forwarded = String(req?.headers?.['x-forwarded-for'] ?? '').split(',')[0].trim();
  return {
    actor,
    ip: (forwarded || req?.ip || null)?.toString().slice(0, 64) ?? null,
    userAgent: String(req?.headers?.['user-agent'] ?? '').slice(0, 500) || null,
    context: `${req?.method} ${String(req?.originalUrl ?? req?.url ?? '').split('?')[0]}`.slice(0, 255),
    requestId: randomUUID(),
  };
}

interface AuditInput {
  entry_id?: string | null;
  action: AuditAction;
  changed_fields?: string[];
  before_data?: Record<string, any> | null;
  after_data?: Record<string, any> | null;
  reason?: string | null;
  import_batch_id?: string | null;
}

/** Saldo negativo: se rechaza y la transacción hace rollback. */
export class NegativeBalanceException extends ConflictException {}

export interface ImportPreviewRow {
  row: number;
  entry_date: string | null;
  detail: string;
  credit: number;
  debit: number;
  voucher_type: VoucherType | null;
  voucher_number: string | null;
  zoho_registration_number: string | null; // 2026-12-09 Javier: Zoho Registration No. (opcional)
  excel_balance: number | null;
  computed_balance: number | null;
  errors: string[];
  warnings: string[];
  duplicate: boolean;
}

export interface ImportPreview {
  rows: ImportPreviewRow[];
  summary: {
    total: number;
    valid: number;
    invalid: number;
    duplicates: number;
    balance_mismatches: number;
    file_name: string;
  };
}

const round2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const money = (n: number) => `$${round2(n).toFixed(2)}`;
/** Comprobantes cuyo número no debe repetirse entre movimientos activos. */
const UNIQUE_VOUCHER_TYPES: VoucherType[] = ['INVOICE'];

const ENTRY_SELECT = `
  id, to_char(entry_date, 'YYYY-MM-DD') AS entry_date_text, entry_date AS _d, seq, detail, credit, debit,
  voucher_type, voucher_number, zoho_registration_number, attachments, status, voided_at, voided_by, void_reason, source,
  import_batch_id, created_by, "createdAt", "updatedAt", balance,
  -- 2026-11-18 Javier: saldo calculado (Credit suma, Debit resta) en orden cronologico; las anuladas no cuentan.
  CASE WHEN status = 'ACTIVE' THEN
    SUM(CASE WHEN status = 'ACTIVE' THEN credit - debit ELSE 0 END) OVER (ORDER BY entry_date, seq ROWS UNBOUNDED PRECEDING)
  END AS calc_balance`;

@Injectable()
export class PettyCashEcuadorService {
  private readonly logger = new Logger(PettyCashEcuadorService.name);

  constructor(private readonly dataSource: DataSource) {}

  // ── CRUD ────────────────────────────────────────────────────────────────────

  async create(dto: CreatePettyCashEcuadorEntryDto, ctx: AuditCtx) {
    const { credit, debit } = this.normalizeAmounts(dto.credit, dto.debit);
    const voucher_type = (dto.voucher_type || null) as VoucherType | null;
    const voucher_number = this.cleanNumber(dto.voucher_number);
    this.assertVoucher(voucher_type, voucher_number);

    const attempt = { action: 'CREATE' as AuditAction, after_data: { ...dto, credit, debit } };
    const id = await this.tx(ctx, attempt, async (m) => {
      await this.assertVoucherUnique(m, voucher_type, voucher_number, null);
      const saved = await m.save(
        m.create(PettyCashEcuadorEntry, {
          entry_date: dto.entry_date,
          detail: dto.detail,
          credit,
          debit,
          balance: dto.balance ?? null,
          voucher_type,
          voucher_number,
          zoho_registration_number: this.cleanNumber(dto.zoho_registration_number),
          attachments: [],
          status: 'ACTIVE',
          source: 'MANUAL',
          created_by: this.person(ctx.actor),
        }),
      );
      await this.audit(m, ctx, { entry_id: saved.id, action: 'CREATE', after_data: this.snapshot(saved) });
      return saved.id;
    });
    return this.findOne(id);
  }

  async findAll(q: QueryPettyCashEcuadorEntriesDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 15;
    // Tabla: del mas reciente al mas antiguo (el export sigue en orden cronologico).
    const { rows, total } = await this.listEntries({ ...q, page, limit, order: 'desc' });
    const summary = await this.summary();
    return { data: rows, total, page, limit, pageCount: Math.max(Math.ceil(total / limit), 1), summary };
  }

  async summary() {
    const [r] = await this.dataSource.query(
      `SELECT COALESCE(SUM(credit),0) AS tc, COALESCE(SUM(debit),0) AS td
         FROM petty_cash_ecuador_entries WHERE status = 'ACTIVE'`,
    );
    const total_credit = round2(Number(r.tc));
    const total_debit = round2(Number(r.td));
    return { current_balance: round2(total_credit - total_debit), total_credit, total_debit };
  }

  async findOne(id: string) {
    const { rows } = await this.listEntries({ id, includeVoided: true });
    if (!rows.length) throw new NotFoundException(`Petty cash entry ${id} not found`);
    return rows[0];
  }

  async update(id: string, dto: UpdatePettyCashEcuadorEntryDto, ctx: AuditCtx) {
    await this.tx(ctx, { action: 'UPDATE', entry_id: id, reason: dto.reason, after_data: { ...dto } }, async (m) => {
      const entry = await m.findOne(PettyCashEcuadorEntry, { where: { id } });
      if (!entry) throw new NotFoundException(`Petty cash entry ${id} not found`);
      if (entry.status === 'VOIDED') throw new ConflictException('A voided entry cannot be edited');

      const before = this.snapshot(entry);
      const changed: string[] = [];

      const next = {
        entry_date: dto.entry_date ?? entry.entry_date,
        detail: dto.detail ?? entry.detail,
        voucher_type: (dto.voucher_type !== undefined ? dto.voucher_type || null : entry.voucher_type) as VoucherType | null,
        voucher_number:
          dto.voucher_number !== undefined ? this.cleanNumber(dto.voucher_number) : entry.voucher_number,
        zoho_registration_number:
          dto.zoho_registration_number !== undefined
            ? this.cleanNumber(dto.zoho_registration_number)
            : entry.zoho_registration_number,
        credit: dto.credit !== undefined ? dto.credit : entry.credit,
        debit: dto.debit !== undefined ? dto.debit : entry.debit,
        balance: dto.balance !== undefined ? dto.balance : entry.balance,
      };
      const amounts = this.normalizeAmounts(next.credit, next.debit);
      next.credit = amounts.credit;
      next.debit = amounts.debit;
      this.assertVoucher(next.voucher_type, next.voucher_number);

      (Object.keys(next) as (keyof typeof next)[]).forEach((k) => {
        if (String(next[k] ?? '') !== String((entry as any)[k] ?? '')) changed.push(k);
      });

      // Adjuntos: lista completa; se auditan como FILE_UPLOAD / FILE_DELETE.
      let added: string[] = [];
      let removed: string[] = [];
      if (dto.attachments !== undefined) {
        const unique = Array.from(new Set(dto.attachments));
        if (unique.length > PETTY_CASH_EC_MAX_FILES) {
          throw new BadRequestException(`An entry accepts at most ${PETTY_CASH_EC_MAX_FILES} files`);
        }
        if (unique.some((k) => !this.isOwnedKey(k, id))) {
          throw new BadRequestException(`Every attachment key must start with "${PETTY_CASH_EC_S3_ROOT}/${id}/"`);
        }
        added = unique.filter((k) => !entry.attachments.includes(k));
        removed = entry.attachments.filter((k) => !unique.includes(k));
        entry.attachments = unique;
      }

      if (!changed.length && !added.length && !removed.length) {
        throw new BadRequestException('No changes detected');
      }

      if (changed.length) {
        if (changed.includes('voucher_type') || changed.includes('voucher_number')) {
          await this.assertVoucherUnique(m, next.voucher_type, next.voucher_number, id);
        }
        Object.assign(entry, next);
      }
      const saved = await m.save(entry);

      const reason = dto.reason;
      if (changed.length) {
        await this.audit(m, ctx, {
          entry_id: id,
          action: 'UPDATE',
          changed_fields: changed,
          before_data: before,
          after_data: this.snapshot(saved),
          reason,
        });
      }
      if (added.length) {
        await this.audit(m, ctx, { entry_id: id, action: 'FILE_UPLOAD', changed_fields: ['attachments'], after_data: { keys: added }, reason });
      }
      if (removed.length) {
        await this.audit(m, ctx, { entry_id: id, action: 'FILE_DELETE', changed_fields: ['attachments'], before_data: { keys: removed }, reason });
      }
    });
    return this.findOne(id);
  }

  async void(id: string, reason: string, ctx: AuditCtx) {
    await this.tx(ctx, { action: 'VOID', entry_id: id, reason }, async (m) => {
      const entry = await m.findOne(PettyCashEcuadorEntry, { where: { id } });
      if (!entry) throw new NotFoundException(`Petty cash entry ${id} not found`);
      if (entry.status === 'VOIDED') throw new ConflictException('The entry is already voided');

      const before = this.snapshot(entry);
      entry.status = 'VOIDED';
      entry.voided_at = new Date();
      entry.voided_by = this.person(ctx.actor);
      entry.void_reason = reason;
      const saved = await m.save(entry);
      await this.audit(m, ctx, {
        entry_id: id,
        action: 'VOID',
        changed_fields: ['status'],
        before_data: before,
        after_data: this.snapshot(saved),
        reason,
      });
    });
    return this.findOne(id);
  }

  /** Registra que alguien abrió un comprobante (FILE_VIEW). */
  async logFileView(id: string, key: string, ctx: AuditCtx) {
    return this.dataSource.transaction(async (m) => {
      const entry = await m.findOne(PettyCashEcuadorEntry, { where: { id } });
      if (!entry) throw new NotFoundException(`Petty cash entry ${id} not found`);
      if (!entry.attachments.includes(key)) throw new BadRequestException('The file does not belong to this entry');
      await this.audit(m, ctx, { entry_id: id, action: 'FILE_VIEW', after_data: { key } });
      return { success: true };
    });
  }

  // ── Importación ─────────────────────────────────────────────────────────────

  async previewImport(file: Express.Multer.File): Promise<ImportPreview> {
    const parsed = await this.parseFile(file);
    return this.buildPreview(this.dataSource.manager, parsed, file.originalname);
  }

  async commitImport(file: Express.Multer.File, ctx: AuditCtx) {
    const parsed = await this.parseFile(file);
    const batchId = randomUUID();

    const result = await this.tx(
      ctx,
      { action: 'IMPORT', import_batch_id: batchId, after_data: { file_name: file.originalname } },
      async (m) => {
        const preview = await this.buildPreview(m, parsed, file.originalname);
        const insertable = preview.rows.filter((r) => !r.errors.length && !r.duplicate);
        if (!insertable.length) {
          throw new BadRequestException('There are no valid rows to import (all rows are invalid or duplicated)');
        }

        const values = insertable.map((r) => ({
          entry_date: r.entry_date as string,
          detail: r.detail,
          credit: r.credit,
          debit: r.debit,
          balance: r.excel_balance,
          voucher_type: r.voucher_type,
          voucher_number: r.voucher_number,
          zoho_registration_number: r.zoho_registration_number,
          attachments: [] as string[],
          status: 'ACTIVE' as const,
          source: 'IMPORT' as const,
          import_batch_id: batchId,
          created_by: this.person(ctx.actor),
        }));
        const inserted = await m.createQueryBuilder().insert().into(PettyCashEcuadorEntry).values(values).execute();

        // Una fila de bitacora por cada movimiento importado (igual que un alta manual), marcada como origen Excel.
        const actorName = ctx.actor ? `${ctx.actor.name} ${ctx.actor.last_name}`.trim() : null;
        const auditRows = inserted.identifiers.map((idObj: any, i: number) => ({
          entry_id: idObj.id as string,
          action: 'CREATE' as AuditAction,
          changed_fields: [] as string[],
          before_data: null,
          after_data: {
            id: idObj.id,
            entry_date: values[i].entry_date,
            detail: values[i].detail,
            credit: values[i].credit,
            debit: values[i].debit,
            balance: values[i].balance,
            voucher_type: values[i].voucher_type,
            voucher_number: values[i].voucher_number,
            zoho_registration_number: values[i].zoho_registration_number,
            attachments: [] as string[],
            status: 'ACTIVE',
            source: 'IMPORT',
          },
          reason: null,
          actor_employee_number: ctx.actor?.employee_number ?? null,
          actor_name: actorName,
          actor_roles: ctx.actor?.roles ?? [],
          ip: ctx.ip,
          user_agent: ctx.userAgent,
          context: ctx.context,
          request_id: ctx.requestId,
          import_batch_id: batchId,
        }));
        for (let i = 0; i < auditRows.length; i += 500) {
          await m.createQueryBuilder().insert().into(PettyCashEcuadorAuditLog).values(auditRows.slice(i, i + 500) as any).execute();
        }

        const summary = {
          file_name: file.originalname,
          total_rows: preview.summary.total,
          inserted: insertable.length,
          skipped_invalid: preview.summary.invalid,
          skipped_duplicates: preview.summary.duplicates,
          balance_mismatches: preview.summary.balance_mismatches,
          entry_ids: inserted.identifiers.map((i: any) => i.id),
        };
        await this.audit(m, ctx, { action: 'IMPORT', after_data: summary, import_batch_id: batchId });
        return summary;
      },
    );

    const { entry_ids, ...rest } = result;
    return { import_batch_id: batchId, ...rest, summary: await this.summary() };
  }

  // ── Excel: export / plantilla ───────────────────────────────────────────────

  async exportExcel(ctx: AuditCtx): Promise<Buffer> {
    const { rows } = await this.listEntries({ includeVoided: false, order: 'asc' });
    const { wb, ws } = this.newWorkbook('Petty Cash Ecuador');

    rows.forEach((e: any) => {
      const row = ws.addRow([
        new Date(`${e.entry_date}T00:00:00Z`),
        e.detail,
        (e.voucher_type ? VOUCHER_TYPE_LABELS[e.voucher_type as VoucherType] ?? e.voucher_type : ''),
        e.voucher_number ?? '',
        e.credit || null,
        e.debit || null,
        e.balance,
        e.zoho_registration_number ?? '',
      ]);
      row.getCell(1).numFmt = 'dd-mmm-yyyy';
      [5, 6, 7].forEach((c) => (row.getCell(c).numFmt = '"$"#,##0.00'));
    });

    await this.dataSource.transaction((m) =>
      this.audit(m, ctx, { action: 'EXPORT', after_data: { rows: rows.length } }),
    );
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  async templateExcel(): Promise<Buffer> {
    const { wb } = this.newWorkbook('Petty Cash Ecuador');
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  // ── Bitácora ────────────────────────────────────────────────────────────────

  async findAudit(q: QueryPettyCashEcuadorAuditDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 25;
    const qb = this.dataSource.getRepository(PettyCashEcuadorAuditLog).createQueryBuilder('a');

    if (q.entryId) qb.andWhere('a.entry_id = :entryId', { entryId: q.entryId });
    if (q.action) qb.andWhere('a.action = :action', { action: q.action });
    if (q.actor) {
      qb.andWhere('(a.actor_employee_number = :actorExact OR a.actor_name ILIKE :actorLike)', {
        actorExact: q.actor,
        actorLike: `%${this.escapeLike(q.actor)}%`,
      });
    }
    if (q.from) qb.andWhere('a.created_at >= CAST(:from AS date)', { from: q.from });
    if (q.to) qb.andWhere("a.created_at < (CAST(:to AS date) + interval '1 day')", { to: q.to });

    qb.orderBy('a.id', 'DESC').skip((page - 1) * limit).take(limit);
    const [data, total] = await qb.getManyAndCount();
    return { data, total, page, limit, pageCount: Math.max(Math.ceil(total / limit), 1) };
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  /** Lista con saldo corrido (calculado sobre TODOS los activos, luego filtrado). */
  private async listEntries(opts: Partial<QueryPettyCashEcuadorEntriesDto> & { id?: string }) {
    const params: any[] = [];
    const where: string[] = [];
    const add = (sql: string, value: any) => {
      params.push(value);
      where.push(sql.replace(/\?/g, `$${params.length}`));
    };

    if (opts.id) add('id = ?', opts.id);
    if (!opts.includeVoided) where.push(`status = 'ACTIVE'`);
    if (opts.from) add('_d >= CAST(? AS date)', opts.from);
    if (opts.to) add('_d <= CAST(? AS date)', opts.to);
    if (opts.voucherType) add('voucher_type = ?', opts.voucherType);
    if (opts.search?.trim()) {
      add('(detail ILIKE ? OR voucher_number ILIKE ? OR zoho_registration_number ILIKE ?)', `%${this.escapeLike(opts.search.trim())}%`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const dir = opts.order === 'desc' ? 'DESC' : 'ASC';
    const base = `WITH ranked AS (SELECT ${ENTRY_SELECT} FROM petty_cash_ecuador_entries)`;

    const [{ count }] = await this.dataSource.query(`${base} SELECT COUNT(*) AS count FROM ranked ${whereSql}`, params);

    let sql = `${base} SELECT * FROM ranked ${whereSql} ORDER BY _d ${dir}, seq ${dir}`;
    const qp = [...params];
    if (opts.limit) {
      const page = opts.page ?? 1;
      qp.push(opts.limit, (page - 1) * opts.limit);
      sql += ` LIMIT $${qp.length - 1} OFFSET $${qp.length}`;
    }
    const raw: any[] = await this.dataSource.query(sql, qp);

    const rows = raw.map((r) => ({
      id: r.id,
      entry_date: r.entry_date_text,
      detail: r.detail,
      credit: Number(r.credit),
      debit: Number(r.debit),
      voucher_type: r.voucher_type,
      voucher_number: r.voucher_number,
      zoho_registration_number: r.zoho_registration_number ?? null,
      attachments: r.attachments ?? [],
      status: r.status,
      voided_at: r.voided_at,
      voided_by: r.voided_by,
      void_reason: r.void_reason,
      source: r.source,
      import_batch_id: r.import_batch_id,
      created_by: r.created_by,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      // 2026-11-18 Javier: antes se devolvia el saldo libre guardado (r.balance); ahora es el saldo calculado.
      balance: r.calc_balance === null || r.calc_balance === undefined ? null : round2(Number(r.calc_balance)),
    }));
    return { rows, total: Number(count) };
  }

  /** Transacción serializada (advisory lock) con registro DENIED si el saldo queda negativo. */
  private async tx<T>(
    ctx: AuditCtx,
    attempt: AuditInput,
    fn: (m: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.dataSource.transaction(async (m) => {
        await m.query(`SELECT pg_advisory_xact_lock(hashtext('petty_cash_ecuador'))`);
        return fn(m);
      });
    } catch (error) {
      if (error instanceof NegativeBalanceException) {
        try {
          await this.dataSource.transaction((m) =>
            this.audit(m, ctx, {
              ...attempt,
              action: 'DENIED',
              reason: [attempt.reason, `Blocked (${attempt.action}): ${error.message}`].filter(Boolean).join(' — '),
              before_data: null,
            }),
          );
        } catch (auditError) {
          this.logger.error('Could not write DENIED audit row', auditError as Error);
        }
      }
      throw error;
    }
  }

  private async audit(m: EntityManager, ctx: AuditCtx, input: AuditInput): Promise<void> {
    await m.insert(PettyCashEcuadorAuditLog, {
      entry_id: input.entry_id ?? null,
      action: input.action,
      changed_fields: input.changed_fields ?? [],
      before_data: input.before_data ?? null,
      after_data: input.after_data ?? null,
      reason: input.reason ?? null,
      actor_employee_number: ctx.actor?.employee_number ?? null,
      actor_name: ctx.actor ? `${ctx.actor.name} ${ctx.actor.last_name}`.trim() : null,
      actor_roles: ctx.actor?.roles ?? [],
      ip: ctx.ip,
      user_agent: ctx.userAgent,
      context: ctx.context,
      request_id: ctx.requestId,
      import_batch_id: input.import_batch_id ?? null,
    });
  }

  private async assertVoucherUnique(m: EntityManager, type: VoucherType | null, number: string | null, excludeId: string | null) {
    if (!number || !type || !UNIQUE_VOUCHER_TYPES.includes(type)) return;
    const [dup] = await m.query(
      `SELECT id FROM petty_cash_ecuador_entries
        WHERE status = 'ACTIVE' AND voucher_type = $1 AND voucher_number = $2 AND ($3::uuid IS NULL OR id <> $3::uuid) LIMIT 1`,
      [type, number, excludeId],
    );
    if (dup) throw new ConflictException(`${VOUCHER_TYPE_LABELS[type]} ${number} is already registered`);
  }

  private async parseFile(file: Express.Multer.File): Promise<ParsedImportRow[]> {
    if (!file?.buffer?.length) throw new BadRequestException('File is required (send it as the "file" field)');
    if (file.size > IMPORT_MAX_BYTES) throw new BadRequestException('The file exceeds 5 MB');
    // .xlsx es un ZIP: firma "PK".
    if (file.buffer[0] !== 0x50 || file.buffer[1] !== 0x4b) throw new BadRequestException('The file is not a valid .xlsx workbook');
    try {
      return (await parseWorkbookBuffer(file.buffer)).rows;
    } catch (e) {
      if (e instanceof ImportFileError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /** Duplicados, verificación de saldo y advertencias — sin escribir nada. */
  private async buildPreview(m: EntityManager, parsed: ParsedImportRow[], fileName: string): Promise<ImportPreview> {
    const existing: any[] = await m.query(
      `SELECT to_char(entry_date,'YYYY-MM-DD') AS d, detail, credit, debit, voucher_type, voucher_number
         FROM petty_cash_ecuador_entries WHERE status = 'ACTIVE'`,
    );
    const key = (d: string | null, detail: string, c: number, db: number) =>
      `${d}|${detail.trim().toLowerCase()}|${round2(c).toFixed(2)}|${round2(db).toFixed(2)}`;
    // 2026-11-19 Javier: antes era un Set (seen) que tambien descartaba filas repetidas DENTRO del archivo
    // (p.ej. dos depositos de $5,000 el mismo dia), y el saldo no cuadraba. Ahora se cuentan los movimientos
    // ya existentes y cada fila del archivo consume uno; solo es duplicado lo que ya esta en la base.
    // const seen = new Set(existing.map((e) => key(e.d, e.detail, Number(e.credit), Number(e.debit))));
    const existingCount = new Map<string, number>();
    for (const e of existing) {
      const ek = key(e.d, e.detail, Number(e.credit), Number(e.debit));
      existingCount.set(ek, (existingCount.get(ek) ?? 0) + 1);
    }
    const vouchers = new Set(existing.filter((e) => e.voucher_number).map((e) => `${e.voucher_type}|${e.voucher_number}`));

    let duplicates = 0;
    let invalid = 0;
    let valid = 0;
    let mismatches = 0;

    const rows: ImportPreviewRow[] = parsed.map((p) => {
      const warnings = [...p.warnings];
      const errors = [...p.errors];
      let duplicate = false;
      let computed: number | null = null;

      if (!errors.length) {
        const k = key(p.entry_date, p.detail, p.credit, p.debit);
        const left = existingCount.get(k) ?? 0;
        if (left > 0) {
          duplicate = true;
          existingCount.set(k, left - 1);
          warnings.push('Duplicate: same date, detail and amount already exist');
        }
      }

      if (p.voucher_type === 'INVOICE' && !p.voucher_number && !errors.length) {
        warnings.push('Invoice without voucher number');
      }
      if (p.voucher_number && vouchers.has(`${p.voucher_type}|${p.voucher_number}`) && !duplicate) {
        warnings.push(`Voucher ${p.voucher_number} is already registered in another entry`);
      }

      if (errors.length) invalid++;
      else if (duplicate) duplicates++;
      else {
        valid++;
      }

      return {
        row: p.row,
        entry_date: p.entry_date,
        detail: p.detail,
        credit: p.credit,
        debit: p.debit,
        voucher_type: p.voucher_type,
        voucher_number: p.voucher_number,
        zoho_registration_number: p.zoho_registration_number,
        excel_balance: p.excel_balance,
        computed_balance: computed,
        errors,
        warnings,
        duplicate,
      };
    });

    return { rows, summary: { total: rows.length, valid, invalid, duplicates, balance_mismatches: mismatches, file_name: fileName } };
  }

  private newWorkbook(sheetName: string) {
    const wb = new Workbook();
    const ws = wb.addWorksheet(sheetName);
    ws.columns = [
      { header: 'FECHA', key: 'fecha', width: 14 },
      { header: 'DETALLE', key: 'detalle', width: 60 },
      { header: 'TIPO COMPROBANTE', key: 'tipo', width: 24 },
      { header: 'N° COMPROBANTE', key: 'numero', width: 22 },
      { header: 'DEPÓSITO', key: 'credito', width: 16 },
      { header: 'GASTO', key: 'debito', width: 16 },
      { header: 'SALDO', key: 'saldo', width: 16 },
      { header: 'N° REGISTRO ZOHO', key: 'zoho', width: 22 }, // 2026-12-09 Javier
    ];
    const head = ws.getRow(1);
    head.height = 22;
    head.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    return { wb, ws };
  }

  private normalizeAmounts(credit?: number | null, debit?: number | null) {
    const c = round2(credit ?? 0);
    const d = round2(debit ?? 0);
    if (c > 0 && d > 0) throw new BadRequestException('An entry cannot have both deposit and expense');
    if (c <= 0 && d <= 0) throw new BadRequestException('Deposit or expense amount is required');
    return { credit: c, debit: d };
  }

  private cleanNumber(value?: string | null): string | null {
    const v = typeof value === 'string' ? value.trim() : '';
    return v ? v : null;
  }

  private assertVoucher(type: VoucherType | null, number: string | null) {
    if (type === 'INVOICE') {
      if (!number) throw new BadRequestException('Invoice number is required (format 001-100-000000000)');
      if (!INVOICE_NUMBER_REGEX.test(number)) {
        throw new BadRequestException('Invalid invoice number (expected format 001-100-000000000)');
      }
    }
  }

  private isOwnedKey(key: string, id: string): boolean {
    if (key.includes('..') || key.includes('\\') || key.includes('//')) return false;
    const segments = key.split('/');
    return (
      segments.length === 3 &&
      segments[0] === PETTY_CASH_EC_S3_ROOT &&
      segments[1].toLowerCase() === id.toLowerCase() &&
      segments[2].length > 0
    );
  }

  private person(actor: HrUser): PettyCashEcuadorPerson {
    return {
      name: actor.name,
      last_name: actor.last_name,
      employee_number: actor.employee_number,
      nova_email: actor.nova_email,
    };
  }

  private snapshot(e: PettyCashEcuadorEntry) {
    return {
      id: e.id,
      entry_date: e.entry_date,
      detail: e.detail,
      credit: e.credit,
      debit: e.debit,
      balance: e.balance,
      voucher_type: e.voucher_type,
      voucher_number: e.voucher_number,
      zoho_registration_number: e.zoho_registration_number,
      attachments: e.attachments,
      status: e.status,
      source: e.source,
    };
  }

  private escapeLike(term: string): string {
    return term.replace(/[\\%_]/g, (c) => `\\${c}`);
  }
}
