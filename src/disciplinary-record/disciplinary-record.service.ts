import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DisciplinaryRecord, DisciplinaryRecordPerson } from './entities/disciplinary-record.entity';
import { CreateDisciplinaryRecordDto } from './dto/create-disciplinary-record.dto';
import { UpdateDisciplinaryRecordDto } from './dto/update-disciplinary-record.dto';
import { SoftDeleteDisciplinaryRecordDto } from './dto/soft-delete-disciplinary-record.dto';
import { MAX_FILES, S3_ROOT } from './disciplinary-record.constants';

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
}

export interface DisciplinaryRecordFilters {
  search?: string;
  /** Match exacto contra employee.employee_number. */
  employeeNumber?: string;
  documentType?: string;
  category?: string;
  acknowledgementStatus?: string;
  followUpStatus?: string;
}

@Injectable()
export class DisciplinaryRecordService {
  private readonly logger = new Logger(DisciplinaryRecordService.name);

  constructor(
    @InjectRepository(DisciplinaryRecord)
    private readonly repository: Repository<DisciplinaryRecord>,
  ) {}

  async create(dto: CreateDisciplinaryRecordDto): Promise<DisciplinaryRecord> {
    const followUpRequired = dto.follow_up_required;
    this.assertDates(dto.incident_date, dto.meeting_date, dto.follow_up_date);
    this.assertFollowUp(followUpRequired, dto.follow_up_date, dto.follow_up_status);

    const record = this.repository.create({
      employee: {
        ...dto.employee,
        multi_position: dto.employee.multi_position ?? [],
        multi_department: dto.employee.multi_department ?? [],
      },
      document_type: dto.document_type,
      incident_date: dto.incident_date || null,
      meeting_date: dto.meeting_date,
      category: dto.category,
      description: dto.description.trim(),
      action_plan: dto.action_plan?.trim() || null,
      follow_up_required: followUpRequired,
      follow_up_date: followUpRequired ? dto.follow_up_date! : null,
      follow_up_status: followUpRequired ? dto.follow_up_status! : null,
      acknowledgement_status: dto.acknowledgement_status,
      notes: dto.notes?.trim() || null,
      created_by: dto.created_by ?? null,
      attachments: [],
    });
    return this.repository.save(record);
  }

  async findAll(page = 1, limit = 15, filters: DisciplinaryRecordFilters = {}): Promise<PaginatedResult<DisciplinaryRecord>> {
    try {
      const qb = this.repository.createQueryBuilder('rec');
      qb.andWhere('rec.deletedAt IS NULL');

      if (filters.search?.trim()) {
        const term = `%${filters.search.trim().toLowerCase()}%`;
        qb.andWhere(
          `(LOWER(rec.employee ->> 'name') LIKE :term
            OR LOWER(rec.employee ->> 'last_name') LIKE :term
            OR LOWER(rec.employee ->> 'employee_number') LIKE :term)`,
          { term },
        );
      }

      if (filters.employeeNumber?.trim()) {
        qb.andWhere(`rec.employee ->> 'employee_number' = :employeeNumber`, {
          employeeNumber: filters.employeeNumber.trim(),
        });
      }
      if (filters.documentType?.trim()) qb.andWhere('rec.document_type = :documentType', { documentType: filters.documentType.trim() });
      if (filters.category?.trim()) qb.andWhere('rec.category = :category', { category: filters.category.trim() });
      if (filters.acknowledgementStatus?.trim()) {
        qb.andWhere('rec.acknowledgement_status = :ack', { ack: filters.acknowledgementStatus.trim() });
      }
      if (filters.followUpStatus?.trim()) {
        qb.andWhere('rec.follow_up_status = :fus', { fus: filters.followUpStatus.trim() });
      }

      qb.orderBy('rec.meeting_date', 'DESC')
        .addOrderBy('rec.createdAt', 'DESC')
        .skip((page - 1) * limit)
        .take(limit);

      const [data, total] = await qb.getManyAndCount();
      return { data, total, page, limit, pageCount: Math.max(Math.ceil(total / limit), 1) };
    } catch (error) {
      this.logger.error('Error fetching DisciplinaryRecord records:', error);
      throw error;
    }
  }

  async findOne(id: string): Promise<DisciplinaryRecord> {
    const record = await this.repository.findOneBy({ id });
    if (!record || record.deletedAt) throw new NotFoundException(`Disciplinary record ${id} not found`);
    return record;
  }

  async update(id: string, dto: UpdateDisciplinaryRecordDto): Promise<DisciplinaryRecord> {
    const record = await this.findOne(id);

    // created_by es el autor original; attachments se valida aparte.
    const { created_by, attachments, ...patch } = dto;
    this.repository.merge(record, patch as Partial<DisciplinaryRecord>);

    // merge() ignora null/undefined en campos opcionales: los limpios explícitos se aplican a mano.
    if (dto.description !== undefined) record.description = dto.description.trim();
    if (dto.action_plan !== undefined) record.action_plan = dto.action_plan?.trim() || null;
    if (dto.notes !== undefined) record.notes = dto.notes?.trim() || null;
    if (dto.incident_date === null) record.incident_date = null;

    // Seguimiento: si ya no se requiere, se limpian fecha y estado; si se requiere, deben venir ambos.
    if (!record.follow_up_required) {
      record.follow_up_date = null;
      record.follow_up_status = null;
    } else {
      if (dto.follow_up_date === null) record.follow_up_date = null;
      if (dto.follow_up_status === null) record.follow_up_status = null;
    }

    if (attachments !== undefined) {
      const unique = Array.from(new Set(attachments));
      if (unique.length > MAX_FILES) throw new BadRequestException(`A disciplinary record accepts at most ${MAX_FILES} files`);
      if (unique.some(k => !this.isOwnedKey(k, id))) {
        throw new BadRequestException(`Every attachment key must start with "${S3_ROOT}/${id}/"`);
      }
      record.attachments = unique;
    }

    this.assertDates(record.incident_date, record.meeting_date, record.follow_up_date);
    this.assertFollowUp(record.follow_up_required, record.follow_up_date, record.follow_up_status);
    this.assertSignedHasFile(record);

    return this.repository.save(record);
  }

  /** Soft delete -- el registro permanece en BD para auditoría. */
  async remove(id: string, dto: SoftDeleteDisciplinaryRecordDto = {}): Promise<DisciplinaryRecord> {
    const record = await this.repository.findOneBy({ id });
    if (!record) throw new NotFoundException(`Disciplinary record ${id} not found`);
    if (record.deletedAt) throw new ConflictException(`Disciplinary record ${id} is already archived`);

    record.deletedAt = new Date();
    record.deletedBy = (dto.deleted_by as DisciplinaryRecordPerson) ?? null;
    return this.repository.save(record);
  }

  // ── Validaciones ──────────────────────────────────────────────────────────

  private assertDates(incident?: string | null, meeting?: string | null, followUp?: string | null): void {
    if (incident && meeting && incident > meeting) {
      throw new BadRequestException('incident_date cannot be after meeting_date');
    }
    if (followUp && meeting && followUp < meeting) {
      throw new BadRequestException('follow_up_date cannot be before meeting_date');
    }
  }

  /** Con seguimiento requerido: fecha y estado obligatorios. */
  private assertFollowUp(required: boolean, date?: string | null, status?: string | null): void {
    if (required && (!date || !status)) {
      throw new BadRequestException('follow_up_date and follow_up_status are required when follow_up_required is true');
    }
  }

  /** Un registro marcado como Signed debe tener al menos el documento firmado adjunto. */
  private assertSignedHasFile(record: DisciplinaryRecord): void {
    if (record.acknowledgement_status === 'SIGNED' && (record.attachments ?? []).length === 0) {
      throw new BadRequestException('A record marked as Signed must have at least one supporting document');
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
