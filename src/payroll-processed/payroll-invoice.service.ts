import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { deletePayrollInvoiceS3File, getPayrollInvoiceSignedUrl } from '../common/aws-services.client';
import { Employee } from '../employees/entities/employee.entity';
import { PayrollProcessed } from './entities/payroll-processed.entity';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_INVOICE_BYTES = 20 * 1024 * 1024;
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

export interface RegisterInvoiceInput {
  /** Key devuelta por aws_services_backend al subir (payroll-invoice/<id>/<uuid>.<ext>). */
  key?: string;
  file_name?: string;
  mime?: string;
  size?: number;
}

export type InvoiceStatus = 'uploaded' | 'pending' | 'unlinked';

/**
 * Facturas de My Payroll. El archivo vive en S3 (aws_services_backend); acá solo la metadata.
 * El empleado solo opera sobre sus propios payrolls (linked_employee_number = JWT).
 * Accounting solo lista/ve/descarga.
 */
@Injectable()
export class PayrollInvoiceService {
  private readonly logger = new Logger(PayrollInvoiceService.name);

  constructor(
    @InjectRepository(PayrollProcessed) private readonly repo: Repository<PayrollProcessed>,
    @InjectRepository(Employee) private readonly employeeRepo: Repository<Employee>,
  ) {}

  private keyPattern(id: string): RegExp {
    return new RegExp(
      `^payroll-invoice/${id}/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(pdf|jpg|png|webp)$`,
      'i',
    );
  }

  /** Payroll activo, propio y con factura requerida. */
  private async mineOrFail(id: string, employeeNumber: string): Promise<PayrollProcessed> {
    const emp = String(employeeNumber ?? '').trim();
    const row = await this.repo
      .createQueryBuilder('p')
      .addSelect('p.invoice_s3_key')
      .where('p.id = :id', { id })
      .andWhere('p.linked_employee_number = :emp', { emp })
      .andWhere('p.reverted_at IS NULL')
      .getOne();
    if (!row) throw new NotFoundException('Payroll no encontrado');
    if (row.invoice_amount == null) throw new BadRequestException('Este payroll no requiere factura');
    return row;
  }

  private bestEffortDelete(id: string, key: string | null | undefined) {
    if (!key) return;
    deletePayrollInvoiceS3File(id, key).catch((e) =>
      this.logger.warn(`No se pudo borrar ${key} de S3 (payroll ${id}): ${e?.message ?? e}`),
    );
  }

  private summary(r: PayrollProcessed) {
    return {
      id: r.id,
      invoice_amount: r.invoice_amount,
      invoice_file_name: r.invoice_file_name,
      invoice_mime: r.invoice_mime,
      invoice_size: r.invoice_size,
      invoice_uploaded_at: r.invoice_uploaded_at,
    };
  }

  // ── Empleado ─────────────────────────────────────────────────────────────

  /** Registra (o reemplaza) la factura ya subida a S3. */
  async register(id: string, employeeNumber: string, input: RegisterInvoiceInput) {
    const row = await this.mineOrFail(id, employeeNumber);
    const key = String(input?.key ?? '');
    if (!this.keyPattern(id).test(key)) throw new BadRequestException('La key de la factura no corresponde a este payroll');
    const mime = String(input?.mime ?? '');
    if (!ALLOWED_MIME.includes(mime)) throw new BadRequestException('Tipo de archivo no permitido (PDF o imagen)');
    const size = Number(input?.size);
    if (!Number.isInteger(size) || size <= 0 || size > MAX_INVOICE_BYTES) {
      throw new BadRequestException('Tamaño de archivo inválido');
    }
    const name =
      String(input?.file_name ?? '').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255) || 'invoice';

    const oldKey = row.invoice_s3_key;
    row.invoice_s3_key = key;
    row.invoice_file_name = name;
    row.invoice_mime = mime;
    row.invoice_size = size;
    row.invoice_uploaded_at = new Date();
    const saved = await this.repo.save(row);
    if (oldKey && oldKey !== key) this.bestEffortDelete(id, oldKey); // reemplazo: limpia el archivo anterior
    this.logger.log(`invoice registered payroll=${id} employee=${employeeNumber}`);
    return this.summary(saved);
  }

  async removeMine(id: string, employeeNumber: string) {
    const row = await this.mineOrFail(id, employeeNumber);
    const oldKey = row.invoice_s3_key;
    row.invoice_s3_key = null;
    row.invoice_file_name = null;
    row.invoice_mime = null;
    row.invoice_size = null;
    row.invoice_uploaded_at = null;
    const saved = await this.repo.save(row);
    this.bestEffortDelete(id, oldKey);
    return this.summary(saved);
  }

  async urlMine(id: string, employeeNumber: string, download: boolean) {
    const row = await this.mineOrFail(id, employeeNumber);
    return this.signed(row, download);
  }

  // ── Accounting ───────────────────────────────────────────────────────────

  async list(filters: { start_date?: string; end_date?: string; company?: string; status?: string; search?: string }) {
    const qb = this.repo
      .createQueryBuilder('p')
      .where('p.reverted_at IS NULL')
      .andWhere('p.invoice_amount IS NOT NULL');

    const { start_date: s, end_date: e } = filters;
    if (s && e) {
      if (!ISO_DATE.test(s) || !ISO_DATE.test(e)) throw new BadRequestException('Fechas inválidas (YYYY-MM-DD)');
      qb.andWhere('p.start_date <= :e AND p.end_date >= :s', { s, e });
    }
    const company = String(filters.company ?? '').toUpperCase();
    if (['NOVA', 'VOUT', 'INSTRUCTOR'].includes(company)) qb.andWhere('p.company = :company', { company });
    const status = String(filters.status ?? '');
    if (status === 'uploaded') qb.andWhere('p.invoice_uploaded_at IS NOT NULL');
    if (status === 'pending') qb.andWhere('p.invoice_uploaded_at IS NULL');

    const rows = await qb.orderBy('p.end_date', 'DESC').addOrderBy('p.processed_at', 'DESC').take(2000).getMany();

    // Nombre del empleado (Nova One). V-Out: el enlazado por nombre; si no hay enlace, el nombre guardado.
    const nums = Array.from(
      new Set(rows.map((r) => String(r.linked_employee_number ?? (r.company === 'VOUT' ? '' : r.employee_number))).filter(Boolean)),
    );
    const emps = nums.length
      ? await this.employeeRepo.find({ where: { employee_number: In(nums) }, select: { employee_number: true, name: true, last_name: true } })
      : [];
    const nameOf = new Map(emps.map((x) => [String(x.employee_number), `${x.last_name ?? ''}, ${x.name ?? ''}`.replace(/^, |, $/g, '').trim()]));

    const q = String(filters.search ?? '').trim().toLowerCase();
    const out = rows
      .map((r) => {
        const linked = r.linked_employee_number ? String(r.linked_employee_number) : null;
        const display =
          (linked && nameOf.get(linked)) ||
          (r.company !== 'VOUT' && nameOf.get(String(r.employee_number))) ||
          r.employee_name ||
          String(r.employee_number);
        const invoice_status: InvoiceStatus = r.invoice_uploaded_at ? 'uploaded' : linked ? 'pending' : 'unlinked';
        return {
          id: r.id,
          company: r.company,
          employee_number: r.employee_number,
          linked_employee_number: linked,
          employee_name: display,
          start_date: r.start_date,
          end_date: r.end_date,
          processed_at: r.processed_at,
          invoice_amount: r.invoice_amount,
          invoice_status,
          invoice_file_name: r.invoice_file_name,
          invoice_mime: r.invoice_mime,
          invoice_size: r.invoice_size,
          invoice_uploaded_at: r.invoice_uploaded_at,
        };
      })
      .filter((r) => !q || `${r.employee_name} ${r.employee_number}`.toLowerCase().includes(q));
    return out;
  }

  async urlForAccounting(id: string, download: boolean) {
    const row = await this.repo
      .createQueryBuilder('p')
      .addSelect('p.invoice_s3_key')
      .where('p.id = :id', { id })
      .andWhere('p.reverted_at IS NULL')
      .getOne();
    if (!row) throw new NotFoundException('Payroll no encontrado');
    return this.signed(row, download);
  }

  private async signed(row: PayrollProcessed, download: boolean) {
    if (!row.invoice_s3_key) throw new ConflictException('Aún no se ha subido la factura');
    try {
      const url = await getPayrollInvoiceSignedUrl(row.id, row.invoice_s3_key, {
        download,
        filename: row.invoice_file_name ?? undefined,
      });
      if (!url) throw new Error('empty url');
      return { url, file_name: row.invoice_file_name, mime: row.invoice_mime };
    } catch (e: any) {
      this.logger.error(`signed url failed payroll=${row.id}: ${e?.message ?? e}`);
      throw new NotFoundException('No se pudo obtener la factura (puede que el archivo ya no exista)');
    }
  }
}
