import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { QueryScheduleAuditDto } from './dto/query-schedule-audit.dto';
import { ScheduleAuditLog } from './schedule-audit-log.entity';

const DEFAULT_LIMIT = 50;
const CHICAGO_TZ = 'America/Chicago';

export interface ScheduleAuditPage {
  total: number;
  limit: number;
  offset: number;
  items: ScheduleAuditLog[];
}

@Injectable()
export class ScheduleAuditService {
  constructor(
    @InjectRepository(ScheduleAuditLog)
    private readonly auditRepo: Repository<ScheduleAuditLog>,
  ) {}

  async findByEmployee(employeeNumber: string, query: QueryScheduleAuditDto): Promise<ScheduleAuditPage> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const offset = query.offset ?? 0;

    const qb = this.auditRepo
      .createQueryBuilder('a')
      .where('a.employee_number = :employeeNumber', { employeeNumber });

    if (query.from) {
      qb.andWhere(`a.created_at >= (:from::date)::timestamp AT TIME ZONE '${CHICAGO_TZ}'`, { from: query.from });
    }
    if (query.to) {
      qb.andWhere(`a.created_at < ((:to::date + 1)::timestamp AT TIME ZONE '${CHICAGO_TZ}')`, { to: query.to });
    }
    if (query.action) qb.andWhere('a.action = :action', { action: query.action });
    if (query.entity_type) qb.andWhere('a.entity_type = :entityType', { entityType: query.entity_type });
    if (query.entity_id) qb.andWhere('a.entity_id = :entityId', { entityId: query.entity_id });
    if (query.register) qb.andWhere('a.register = :register', { register: query.register });

    const actor = query.actor?.trim();
    if (actor) {
      const like = `%${actor.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      qb.andWhere('(a.actor_employee_number = :actor OR a.actor_name ILIKE :like)', { actor, like });
    }

    const [items, total] = await qb
      .orderBy('a.created_at', 'DESC')
      .addOrderBy('a.id', 'DESC')
      .take(limit)
      .skip(offset)
      .getManyAndCount();

    return { total, limit, offset, items };
  }
}
