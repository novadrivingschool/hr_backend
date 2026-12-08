import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, Repository } from 'typeorm';
import { TimeOffRequest } from '../time_off_request/entities/time_off_request.entity';
import { StatusEnum, TimeTypeEnum } from '../time_off_request/enums';
import { TimeOffRequestService } from '../time_off_request/time_off_request.service';
import { HrUser } from '../common/current-user';
import { MasterEditTorDto } from './tor-master-edit.dto';

const STATUS_VALUES = Object.values(StatusEnum) as string[];
const hhmm = (t?: string | null) => String(t ?? '').substring(0, 5);

export interface MasterListQuery {
  status?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page: number;
  limit: number;
}

/**
 * Master Edit TOR (IT): corrige SOLO las fechas y horas de un TOR en cualquier estado, sin pasar por el flujo
 * de etapas (sin coordinator/HR, sin correos ni campanas). Autorización: permiso `it_tor_master_edit` (ver controller).
 *
 * Si el TOR está Approved, sus eventos del Master Schedule se borran y se vuelven a crear con las fechas nuevas
 * (mismos helpers que approve/cancel del flujo original). En cualquier otro estado no debe haber eventos.
 */
@Injectable()
export class TorMasterEditService {
  private readonly logger = new Logger(TorMasterEditService.name);

  constructor(
    @InjectRepository(TimeOffRequest) private readonly repo: Repository<TimeOffRequest>,
    private readonly original: TimeOffRequestService,
  ) { }

  // ───────────────────────── Lectura ─────────────────────────

  async list(q: MasterListQuery) {
    const qb = this.repo.createQueryBuilder('request');

    if (q.status && STATUS_VALUES.includes(q.status)) {
      qb.andWhere('request.status = :status', { status: q.status });
    }

    if (q.search) {
      qb.andWhere(new Brackets((sqb) => {
        sqb.orWhere(`(request.employee_data ->> 'name') || ' ' || (request.employee_data ->> 'last_name') ILIKE :search`, { search: `%${q.search}%` });
        sqb.orWhere(`request.employee_data ->> 'employee_number' ILIKE :search`, { search: `%${q.search}%` });
        sqb.orWhere(`request.id::text ILIKE :search`, { search: `%${q.search}%` }); // UUID completo o parcial
      }));
    }

    // Mismo criterio de solapamiento que el listado del flujo original (fechas SOLICITADAS, no createdDate).
    if (q.dateFrom || q.dateTo) {
      const from = q.dateFrom ?? q.dateTo;
      const to = q.dateTo ?? q.dateFrom;
      qb.andWhere(new Brackets((sqb) => {
        sqb.orWhere(`(request."hourDate" IS NOT NULL AND request."hourDate" >= :dateFrom AND request."hourDate" <= :dateTo)`);
        sqb.orWhere(`(request."startDate" IS NOT NULL AND request."startDate" <= :dateTo AND COALESCE(request."endDate", request."startDate") >= :dateFrom)`);
      }));
      qb.setParameters({ dateFrom: from, dateTo: to });
    }

    const [data, total] = await qb
      .orderBy('request.createdAt', 'DESC')
      .addOrderBy('request.id', 'DESC')
      .skip((q.page - 1) * q.limit)
      .take(q.limit)
      .getManyAndCount();

    return { data, total, page: q.page, limit: q.limit, totalPages: Math.max(1, Math.ceil(total / q.limit)) };
  }

  async findOne(id: string): Promise<TimeOffRequest> {
    const tor = await this.repo.findOne({ where: { id } });
    if (!tor) throw new NotFoundException(`Time-off request with ID ${id} not found`);
    return tor;
  }

  // ───────────────────────── Edición (solo fechas y horas) ─────────────────────────

  async update(id: string, dto: MasterEditTorDto, editor: HrUser) {
    const tor = await this.findOne(id);
    const before = { startDate: tor.startDate, endDate: tor.endDate, hourDate: tor.hourDate, startTime: tor.startTime, endTime: tor.endTime, dateOrRange: tor.dateOrRange };
    const isDays = tor.timeType === TimeTypeEnum.Days;

    // Solo se aceptan los campos del tipo que ya tiene el TOR (un TOR Days no recibe horas y viceversa).
    const allowed = isDays ? ['startDate', 'endDate'] : ['hourDate', 'startTime', 'endTime'];
    const sent = (['startDate', 'endDate', 'hourDate', 'startTime', 'endTime'] as const).filter((k) => dto[k] !== undefined);
    const invalid = sent.filter((k) => !allowed.includes(k));
    if (invalid.length) throw new BadRequestException(`A "${tor.timeType}" request cannot edit: ${invalid.join(', ')}.`);
    if (!sent.length) throw new BadRequestException('Nothing to update.');

    for (const k of sent) (tor as any)[k] = dto[k];

    if (isDays) {
      if (!tor.startDate || !tor.endDate) throw new BadRequestException('Days requires startDate and endDate.');
      if (tor.endDate < tor.startDate) throw new BadRequestException('endDate cannot be before startDate.');
      tor.dateOrRange = `${tor.startDate} to ${tor.endDate}`; // mismo formato que arma el formulario del empleado
    } else {
      if (!tor.hourDate || !tor.startTime || !tor.endTime) throw new BadRequestException('Hours requires hourDate, startTime and endTime.');
      if (hhmm(tor.endTime) <= hhmm(tor.startTime)) throw new BadRequestException('endTime must be after startTime.');
      tor.dateOrRange = `${tor.hourDate}, ${hhmm(tor.startTime)}–${hhmm(tor.endTime)}`;
    }

    const saved = await this.repo.save(tor);
    this.logger.log(
      `[MASTER EDIT TOR] id=${saved.id} employee=${saved.employee_data?.employee_number} editor=${editor.employee_number} ` +
      `before=${JSON.stringify(before)} after=${JSON.stringify({ startDate: saved.startDate, endDate: saved.endDate, hourDate: saved.hourDate, startTime: saved.startTime, endTime: saved.endTime, dateOrRange: saved.dateOrRange })}`,
    );

    // Master Schedule: los helpers no lanzan (errores → warn en el log), así que `schedule_synced` = "se intentó".
    let scheduleSynced = false;
    if (saved.status === StatusEnum.Approved) {
      await (this.original as any)._deleteScheduleEventsFromTimeOff(saved);
      await (this.original as any)._createScheduleEventsFromTimeOff(saved);
      scheduleSynced = true;
    }

    const who = `${editor.name} ${editor.last_name}`.trim() || editor.employee_number;
    return { message: `Dates/hours updated by ${who} (Master Edit)`, schedule_synced: scheduleSynced, data: saved };
  }
}
