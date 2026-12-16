import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { Employee } from '../employees/entities/employee.entity';

import { HrUser } from '../common/current-user';
import { PayrollProcessed } from './entities/payroll-processed.entity';
import { decryptSnapshot, encryptSnapshot } from './payroll-snapshot-crypto';

export const PAYROLL_COMPANIES = ['NOVA', 'VOUT', 'INSTRUCTOR'] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface ProcessPayrollInput {
  company?: string;
  employee_number?: string;
  start_date?: string;
  end_date?: string;
  /** PDF del payroll en base64 (el mismo que se revisó al procesar). */
  pdf_base64?: string;
  /** Nombre completo del empleado según la fuente (requerido para resolver V-Out → Nova). */
  employee_name?: string;
  /**
   * Solo NOVA/VOUT: employee_number (de Nova One) del mismo empleado en Instructor/Teacher.
   * Si viene, el PDF es el combinado y se marca TAMBIÉN el payroll de INSTRUCTOR (mismo rango).
   */
  instructor_employee_number?: string;
  /** Monto bruto que el empleado debe facturar por este payroll (antes de advanced/deducciones). */
  invoice_amount?: number;
}

export type LinkStatus = 'linked' | 'not_found' | 'ambiguous' | 'no_name';

/** Nombre normalizado e independiente del orden: sin acentos/puntuación, tokens ordenados. */
const nameKey = (s: string): string =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(' ');

const MAX_PDF_BYTES = 20 * 1024 * 1024;

@Injectable()
export class PayrollProcessedService {
  private readonly logger = new Logger(PayrollProcessedService.name);

  constructor(
    @InjectRepository(PayrollProcessed)
    private readonly repo: Repository<PayrollProcessed>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * ¿Qué empleado de Nova One verá este payroll? NOVA/INSTRUCTOR: el mismo número.
   * VOUT: otra BD/otro número → match EXACTO por nombre completo (name + last_name,
   * sin acentos ni orden) contra empleados Active de Nova. Solo se enlaza si el match
   * es único: ante 0 o 2+ NO se publica a nadie (evita mostrar un payroll a un homónimo).
   */
  private async resolveLink(
    company: string,
    emp: string,
    employeeName?: string,
  ): Promise<{ status: LinkStatus; linked: string | null }> {
    if (company !== 'VOUT') return { status: 'linked', linked: emp };
    const key = nameKey(employeeName ?? '');
    if (!key) return { status: 'no_name', linked: null };

    const actives = await this.employeeRepo.find({
      where: { status: 'Active' },
      select: { employee_number: true, name: true, last_name: true },
    });
    const matches = actives.filter((e) => nameKey(`${e.name ?? ''} ${e.last_name ?? ''}`) === key);
    if (matches.length === 1) return { status: 'linked', linked: String(matches[0].employee_number) };
    return { status: matches.length === 0 ? 'not_found' : 'ambiguous', linked: null };
  }

  private validateCompany(company?: string): string {
    const c = String(company ?? '').trim().toUpperCase();
    if (!(PAYROLL_COMPANIES as readonly string[]).includes(c)) {
      throw new BadRequestException(`company debe ser uno de: ${PAYROLL_COMPANIES.join(', ')}`);
    }
    return c;
  }

  private validateRange(start?: string, end?: string): { start: string; end: string } {
    const s = String(start ?? '').trim();
    const e = String(end ?? '').trim();
    if (!ISO_DATE.test(s) || !ISO_DATE.test(e) || Number.isNaN(Date.parse(s)) || Number.isNaN(Date.parse(e))) {
      throw new BadRequestException('start_date y end_date deben tener formato YYYY-MM-DD');
    }
    if (s > e) throw new BadRequestException('start_date no puede ser mayor que end_date');
    return { start: s, end: e };
  }

  private fullName(user: HrUser): string {
    return `${user?.name ?? ''} ${user?.last_name ?? ''}`.trim() || String(user?.employee_number ?? '');
  }

  /** Registros ACTIVOS que se solapan (o tocan en 1 día) con el rango dado. */
  async findOverlapping(company: string, start: string, end: string, employeeNumber?: string) {
    const qb = this.repo
      .createQueryBuilder('p')
      .where('p.company = :company', { company })
      .andWhere('p.reverted_at IS NULL')
      .andWhere('p.start_date <= :end', { end })
      .andWhere('p.end_date >= :start', { start });
    if (employeeNumber) qb.andWhere('p.employee_number = :emp', { emp: employeeNumber });
    return qb.orderBy('p.start_date', 'ASC').getMany();
  }

  async list(company?: string, startDate?: string, endDate?: string) {
    const c = this.validateCompany(company);
    const { start, end } = this.validateRange(startDate, endDate);
    return this.findOverlapping(c, start, end);
  }

  async process(input: ProcessPayrollInput, user: HrUser) {
    const company = this.validateCompany(input.company);
    const { start, end } = this.validateRange(input.start_date, input.end_date);
    const emp = String(input.employee_number ?? '').trim();
    if (!emp) throw new BadRequestException('employee_number es requerido');

    const pdf = Buffer.from(String(input.pdf_base64 ?? ''), 'base64');
    if (!pdf.length || pdf.subarray(0, 4).toString('latin1') !== '%PDF') {
      throw new BadRequestException('pdf_base64 es requerido y debe ser un PDF válido');
    }
    if (pdf.length > MAX_PDF_BYTES) throw new BadRequestException('El PDF excede 20 MB');
    // Falla antes de tocar la BD si la llave no está configurada.
    const encrypted = encryptSnapshot(pdf, `${company}|${emp}|${start}|${end}`);
    const link = await this.resolveLink(company, emp, input.employee_name);
    const instrEmp = company === 'INSTRUCTOR' ? '' : String(input.instructor_employee_number ?? '').trim();
    let invoiceAmount: number | null = null;
    if (input.invoice_amount != null) {
      const n = Number(input.invoice_amount);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new BadRequestException('invoice_amount inválido');
      invoiceAmount = Math.round(n * 100) / 100;
    }

    // Transacción + advisory lock por empleado/empresa: evita que dos usuarios
    // procesen rangos solapados a la vez (check-then-insert sin carrera).
    return this.dataSource.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payroll_processed:${company}:${emp}`]);
      if (instrEmp) {
        // Orden fijo de locks (principal → INSTRUCTOR) para evitar deadlocks entre usuarios.
        await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payroll_processed:INSTRUCTOR:${instrEmp}`]);
      }

      const overlap = await em
        .getRepository(PayrollProcessed)
        .createQueryBuilder('p')
        .where('p.company = :company AND p.employee_number = :emp', { company, emp })
        .andWhere('p.reverted_at IS NULL')
        .andWhere('p.start_date <= :end AND p.end_date >= :start', { start, end })
        .getOne();

      if (overlap) {
        throw new ConflictException({
          statusCode: 409,
          error: 'PAYROLL_OVERLAP',
          message: `Ya existe un payroll procesado (${overlap.start_date} → ${overlap.end_date}) que se solapa con ${start} → ${end}.`,
          overlap,
        });
      }

      if (instrEmp) {
        const instrOverlap = await em
          .getRepository(PayrollProcessed)
          .createQueryBuilder('p')
          .where("p.company = 'INSTRUCTOR' AND p.employee_number = :ie", { ie: instrEmp })
          .andWhere('p.reverted_at IS NULL')
          .andWhere('p.start_date <= :end AND p.end_date >= :start', { start, end })
          .getOne();
        if (instrOverlap) {
          throw new ConflictException({
            statusCode: 409,
            error: 'PAYROLL_OVERLAP',
            message: `Instructor/Teacher ya tiene un payroll procesado (${instrOverlap.start_date} → ${instrOverlap.end_date}) que se solapa con ${start} → ${end}. Revíertelo primero.`,
            overlap: instrOverlap,
          });
        }
      }

      const repo = em.getRepository(PayrollProcessed);
      const saved = await repo.save(
        repo.create({
          company,
          employee_number: emp,
          start_date: start,
          end_date: end,
          processed_by_employee_number: String(user?.employee_number ?? ''),
          processed_by_name: this.fullName(user),
          pdf_encrypted: encrypted,
          employee_name: String(input.employee_name ?? '').trim().slice(0, 200) || null,
          linked_employee_number: link.linked,
          invoice_amount: invoiceAmount,
        }),
      );
      let paired = false;
      if (instrEmp) {
        // Compañero INSTRUCTOR: sin PDF (el combinado vive en el principal) y enlazado por paired_id.
        const companion = await repo.save(
          repo.create({
            company: 'INSTRUCTOR',
            employee_number: instrEmp,
            start_date: start,
            end_date: end,
            processed_by_employee_number: String(user?.employee_number ?? ''),
            processed_by_name: this.fullName(user),
            pdf_encrypted: null,
            employee_name: null,
            linked_employee_number: instrEmp,
            paired_id: saved.id,
          }),
        );
        saved.paired_id = companion.id;
        await repo.update({ id: saved.id }, { paired_id: companion.id });
        paired = true;
      }
      // Nunca devolver el blob cifrado al cliente.
      const { pdf_encrypted: _omit, ...safe } = saved;
      return { ...safe, link_status: link.status, paired };
    });
  }

  async revert(id: string, reason: string | undefined, user: HrUser) {
    const why = String(reason ?? '').trim();
    if (why.length < 3) throw new BadRequestException('Indica el motivo de la reversión (mínimo 3 caracteres)');

    const row = await this.repo.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Registro de payroll procesado no encontrado');
    if (row.reverted_at) throw new ConflictException('Este payroll ya había sido revertido');

    // Si es un payroll combinado, se revierte también su pareja (siempre sincronizados).
    const pair = row.paired_id ? await this.repo.findOne({ where: { id: row.paired_id } }) : null;
    const apply = (r: PayrollProcessed) => {
      r.reverted_at = new Date();
      r.reverted_by_employee_number = String(user?.employee_number ?? '');
      r.reverted_by_name = this.fullName(user);
      r.revert_reason = why;
      r.pdf_encrypted = null; // el empleado deja de verlo y no se retiene el PDF
      return r;
    };
    const toSave = [apply(row)];
    if (pair && !pair.reverted_at) toSave.push(apply(pair));
    const saved = await this.repo.save(toSave);
    return saved[0];
  }

  // ── My Payroll (empleado autenticado, solo lo suyo) ──────────────────────

  async listMine(employeeNumber: string) {
    const emp = String(employeeNumber ?? '').trim();
    if (!emp) return [];
    return this.repo
      .createQueryBuilder('p')
      .select([
        'p.id', 'p.company', 'p.start_date', 'p.end_date', 'p.processed_at',
        'p.invoice_amount', 'p.invoice_file_name', 'p.invoice_mime', 'p.invoice_size', 'p.invoice_uploaded_at',
      ])
      .where('p.linked_employee_number = :emp', { emp })
      .andWhere('p.reverted_at IS NULL')
      .andWhere('p.pdf_encrypted IS NOT NULL')
      .orderBy('p.end_date', 'DESC')
      .addOrderBy('p.processed_at', 'DESC')
      .getMany();
  }

  async getMyPdf(id: string, employeeNumber: string): Promise<{ buffer: Buffer; filename: string }> {
    const emp = String(employeeNumber ?? '').trim();
    const row = await this.repo
      .createQueryBuilder('p')
      .addSelect('p.pdf_encrypted')
      .where('p.id = :id', { id })
      .andWhere('p.linked_employee_number = :emp', { emp })
      .andWhere('p.reverted_at IS NULL')
      .getOne();
    if (!row || !row.pdf_encrypted) throw new NotFoundException('Payroll no encontrado');

    const buffer = decryptSnapshot(
      row.pdf_encrypted,
      `${row.company}|${row.employee_number}|${row.start_date}|${row.end_date}`,
    );
    this.logger.log(`my-payroll read employee=${emp} id=${id}`);
    return { buffer, filename: `Payroll_${row.company}_${row.start_date}_${row.end_date}.pdf` };
  }
}
