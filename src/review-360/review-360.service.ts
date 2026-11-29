import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Review360, Review360Person } from './entities/review-360.entity';
import { CreateReview360Dto } from './dto/create-review-360.dto';
import { UpdateReview360Dto } from './dto/update-review-360.dto';
import { SoftDeleteReview360Dto } from './dto/soft-delete-review-360.dto';
import { pushBellNotification } from 'src/common/it-api.client';
import { Review360EmailApiClient, Review360Event } from './api/review-360-email.api';
import { resolveReview360NotificationTargets } from './review-360-notification-targets';

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
}

export interface Review360Filters {
  search?: string;
  /** Match exacto contra employee.employee_number. */
  employeeNumber?: string;
}

/** Prefijo de S3 — debe coincidir con REVIEW_360_S3_ROOT en aws_services_backend. */
const S3_ROOT = 'reviews-360';
/** Máximo de archivos por 360 — debe coincidir con MAX_FILES_PER_REVIEW_360 en aws_services_backend. */
const MAX_FILES = 5;

@Injectable()
export class Review360Service {
  private readonly logger = new Logger(Review360Service.name);
  private readonly emailApi = new Review360EmailApiClient();

  constructor(
    @InjectRepository(Review360)
    private readonly repository: Repository<Review360>,
  ) {}

  async create(dto: CreateReview360Dto): Promise<Review360> {
    this.assertPeriod(dto.period_start, dto.period_end);
    this.assertRatePair(dto.new_rate, dto.new_rate_effective_date);

    const record = this.repository.create({
      employee: {
        ...dto.employee,
        multi_position: dto.employee.multi_position ?? [],
        multi_department: dto.employee.multi_department ?? [],
      },
      period_start: dto.period_start,
      period_end: dto.period_end,
      new_rate: dto.new_rate ?? null,
      new_rate_effective_date: dto.new_rate_effective_date ?? null,
      notes: dto.notes?.trim() || null,
      created_by: dto.created_by ?? null,
      attachments: [],
    });
    const saved = await this.repository.save(record);

    // Aviso a la lista «360» solo si el 360 trae nuevo rate. Best-effort: nunca rompe el guardado.
    if (this.hasRate(saved.new_rate)) {
      this.notifyRate(saved, 'created', dto.created_by ?? null).catch((err) =>
        this.logger.warn(`[create] 360 notifications failed (non-blocking): ${err?.message}`),
      );
    }
    return saved;
  }

  async findAll(page = 1, limit = 15, filters: Review360Filters = {}): Promise<PaginatedResult<Review360>> {
    try {
      const qb = this.repository.createQueryBuilder('review');
      qb.andWhere('review.deletedAt IS NULL');

      if (filters.search?.trim()) {
        const term = `%${filters.search.trim().toLowerCase()}%`;
        qb.andWhere(
          `(LOWER(review.employee ->> 'name') LIKE :term
            OR LOWER(review.employee ->> 'last_name') LIKE :term
            OR LOWER(review.employee ->> 'employee_number') LIKE :term)`,
          { term },
        );
      }

      if (filters.employeeNumber?.trim()) {
        qb.andWhere(`review.employee ->> 'employee_number' = :employeeNumber`, {
          employeeNumber: filters.employeeNumber.trim(),
        });
      }

      qb.orderBy('review.period_end', 'DESC')
        .addOrderBy('review.createdAt', 'DESC')
        .skip((page - 1) * limit)
        .take(limit);

      const [data, total] = await qb.getManyAndCount();
      return { data, total, page, limit, pageCount: Math.max(Math.ceil(total / limit), 1) };
    } catch (error) {
      this.logger.error('Error fetching Review360 records:', error);
      throw error;
    }
  }

  async findOne(id: string): Promise<Review360> {
    const record = await this.repository.findOneBy({ id });
    if (!record || record.deletedAt) throw new NotFoundException(`Review 360 ${id} not found`);
    return record;
  }

  async update(id: string, dto: UpdateReview360Dto): Promise<Review360> {
    const record = await this.findOne(id);
    // Rate/fecha antes de aplicar el patch: sirve para saber si el rate se agregó o cambió.
    const prevRate = record.new_rate;
    const prevEffective = record.new_rate_effective_date;

    // created_by es el autor original; updated_by solo identifica a quien edita (no se guarda); attachments se valida aparte.
    const { created_by, updated_by, attachments, ...patch } = dto;
    this.repository.merge(record, patch as Partial<Review360>);

    // merge() ignora null/undefined en campos opcionales: los limpios explícitos se aplican a mano.
    if (dto.notes !== undefined) record.notes = dto.notes?.trim() || null;
    if (dto.new_rate === null) record.new_rate = null;
    if (dto.new_rate_effective_date === null) record.new_rate_effective_date = null;

    if (attachments !== undefined) {
      const unique = Array.from(new Set(attachments));
      if (unique.length > MAX_FILES) throw new BadRequestException(`A 360 review accepts at most ${MAX_FILES} files`);
      if (unique.some(k => !this.isOwnedKey(k, id))) {
        throw new BadRequestException(`Every attachment key must start with "${S3_ROOT}/${id}/"`);
      }
      record.attachments = unique;
    }

    this.assertPeriod(record.period_start, record.period_end);
    this.assertRatePair(record.new_rate, record.new_rate_effective_date);

    const saved = await this.repository.save(record);

    // Aviso solo cuando el rate se agrega o cambia (o cambia su fecha efectiva); editar otros campos no avisa.
    const rateChanged =
      this.hasRate(saved.new_rate) &&
      (!this.hasRate(prevRate) || Number(prevRate) !== Number(saved.new_rate) || prevEffective !== saved.new_rate_effective_date);
    if (rateChanged) {
      this.notifyRate(saved, 'rate_updated', updated_by ?? null).catch((err) =>
        this.logger.warn(`[update] 360 notifications failed (non-blocking): ${err?.message}`),
      );
    }
    return saved;
  }

  /** Soft delete -- el registro permanece en BD para auditoría. */
  async remove(id: string, dto: SoftDeleteReview360Dto = {}): Promise<Review360> {
    const record = await this.repository.findOneBy({ id });
    if (!record) throw new NotFoundException(`Review 360 ${id} not found`);
    if (record.deletedAt) throw new ConflictException(`Review 360 ${id} is already archived`);

    record.deletedAt = new Date();
    record.deletedBy = (dto.deleted_by as Review360Person) ?? null;
    return this.repository.save(record);
  }

  // ── Notificaciones (correo + campanita a la lista «360») ──────────────────

  private hasRate(rate?: number | null): boolean {
    return rate !== null && rate !== undefined;
  }

  /**
   * Avisa a la lista «Employees settings > 360» (correo + campanita). Un solo aviso por persona y sin quien
   * registró/editó el 360. Si la lista está vacía o nova-one no responde, no hace nada.
   */
  private async notifyRate(saved: Review360, event: Review360Event, actor: { employee_number?: string; nova_email?: string; name?: string; last_name?: string } | null): Promise<void> {
    const targets = await resolveReview360NotificationTargets();
    const actorNumber = String(actor?.employee_number ?? '');
    const actorEmail = String(actor?.nova_email ?? '').trim().toLowerCase();
    const seenEmails = new Set<string>();
    const recipients = targets.objects.filter((o) => {
      const n = String(o.employee_number ?? '');
      const e = String(o.nova_email ?? '').trim().toLowerCase();
      if (!n || !e || n === actorNumber || e === actorEmail || seenEmails.has(e)) return false;
      seenEmails.add(e);
      return true;
    });
    if (!recipients.length) return;

    const emp = saved.employee;
    const who = `${emp.name} ${emp.last_name}`.trim();
    const rate = `$${Number(saved.new_rate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    // En ediciones, «registrado por» es quien editó; en altas, quien creó el 360.
    const formData = { ...saved, created_by: actor ?? saved.created_by };

    const results = await Promise.allSettled([
      this.emailApi.sendByObjects({ recipientsObjects: recipients, event, formData }),
      pushBellNotification({
        category: 'review_360',
        type: event === 'created' ? 'review_360_new_rate' : 'review_360_rate_updated',
        title: `[360 LIST] ${event === 'created' ? 'New rate' : 'Rate updated'} · ${who}`,
        message: `${who} (${emp.employee_number}): ${rate} effective ${saved.new_rate_effective_date}.`,
        link: '/employees',
        source_id: saved.id,
        recipients: recipients.map((o) => String(o.employee_number)),
      }),
    ]);
    ['360-list email', 'bell'].forEach((label, i) => {
      const r = results[i];
      if (r.status === 'rejected') this.logger.warn(`[notify ${event}] ${label} failed: ${(r.reason as any)?.message ?? r.reason}`);
    });
  }

  // ── Validaciones ──────────────────────────────────────────────────────────

  private assertPeriod(start: string, end: string): void {
    if (start && end && end < start) {
      throw new BadRequestException('period_end cannot be before period_start');
    }
  }

  /** new_rate y su fecha efectiva van juntos: ambos o ninguno. */
  private assertRatePair(rate?: number | null, effective?: string | null): void {
    const hasRate = rate !== null && rate !== undefined;
    const hasDate = !!effective;
    if (hasRate !== hasDate) {
      throw new BadRequestException('new_rate and new_rate_effective_date must be provided together');
    }
  }

  private isOwnedKey(key: string, id: string): boolean {
    if (key.includes('..') || key.includes('\\') || key.includes('//')) return false;
    const segments = key.split('/');
    return (
      segments.length === 3 &&
      segments[0] === S3_ROOT &&
      segments[1].toLowerCase() === id.toLowerCase() &&
      segments[2].length > 0
    );
  }
}
