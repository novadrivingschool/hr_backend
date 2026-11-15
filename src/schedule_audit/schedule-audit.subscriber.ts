import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  EntitySubscriberInterface,
  InsertEvent,
  RemoveEvent,
  UpdateEvent,
} from 'typeorm';

import { AuditContext, getAuditContext } from './audit-context';
import { ScheduleAuditAction, ScheduleAuditLog } from './schedule-audit-log.entity';
import {
  TrackedTable,
  buildSnapshot,
  classifyUpdate,
  isIgnoredField,
  isTrackedTable,
  toDateOnly,
} from './schedule-audit.helpers';

interface AuditWrite {
  table: TrackedTable;
  action: ScheduleAuditAction;
  /** Entidad (o databaseEntity) para resolver employee_number. */
  rawEntity: any;
  entityId: number | null;
  before: Record<string, any> | null;
  after: Record<string, any> | null;
  changedFields: string[];
}

/**
 * Registra en schedule_audit_log todo INSERT / UPDATE / REMOVE de
 * schedule_event y fixed_schedule hecho con repository.save() o .remove().
 *
 * IMPORTANTE: repository.delete() y createQueryBuilder().delete() NO disparan
 * subscribers de TypeORM. Los borrados de estas tablas deben hacerse con
 * find() + remove(); de lo contrario no quedan en la bitacora.
 *
 * Escribe con event.manager => misma transaccion que el cambio auditado. Si el
 * registro falla, falla (y revierte) el cambio: no se permite un cambio sin traza.
 */
@Injectable()
export class ScheduleAuditSubscriber implements EntitySubscriberInterface {
  private readonly logger = new Logger(ScheduleAuditSubscriber.name);

  constructor(@InjectDataSource() dataSource: DataSource) {
    dataSource.subscribers.push(this);
  }

  async afterInsert(event: InsertEvent<any>): Promise<void> {
    const table = event.metadata.tableName;
    if (!isTrackedTable(table) || !event.entity) return;

    const after = buildSnapshot(event.entity);
    await this.write(event.manager, {
      table,
      action: 'CREATE',
      rawEntity: event.entity,
      entityId: this.toId(after.id),
      before: null,
      after,
      changedFields: [],
    });
  }

  async afterUpdate(event: UpdateEvent<any>): Promise<void> {
    const table = event.metadata.tableName;
    if (!isTrackedTable(table) || !event.entity) return;

    const changedFields = (event.updatedColumns ?? [])
      .map((column) => column.propertyName)
      .filter((field) => !isIgnoredField(field));
    if (event.updatedRelations?.length) changedFields.push('schedule');

    // updated_at cambia en cada save(); sin cambios reales no hay nada que auditar.
    if (!changedFields.length) return;

    const after = buildSnapshot(event.entity);
    const before = event.databaseEntity ? buildSnapshot(event.databaseEntity) : null;
    // databaseEntity viene sin relaciones: si el horario no cambio de dueno, schedule_id es el mismo.
    if (before && !event.updatedRelations?.length) before.schedule_id ??= after.schedule_id ?? null;

    await this.write(event.manager, {
      table,
      action: classifyUpdate(changedFields, before, after),
      rawEntity: event.entity,
      entityId: this.toId(after.id ?? before?.id),
      before,
      after,
      changedFields,
    });
  }

  async beforeRemove(event: RemoveEvent<any>): Promise<void> {
    const table = event.metadata.tableName;
    if (!isTrackedTable(table)) return;

    const source = event.databaseEntity ?? event.entity;
    if (!source) return;

    const before = buildSnapshot(source);
    // databaseEntity viene sin relaciones; la entidad pasada a remove() suele traer `schedule`.
    before.schedule_id ??= (event.entity as any)?.schedule?.id ?? null;
    await this.write(event.manager, {
      table,
      action: 'DELETE',
      rawEntity: source,
      entityId: this.toId(before.id ?? event.entityId),
      before,
      after: null,
      changedFields: [],
    });
  }

  private async write(manager: EntityManager, w: AuditWrite): Promise<void> {
    const ctx = getAuditContext();

    try {
      const snapshot = w.after ?? w.before ?? {};
      const employeeNumber = await this.resolveEmployeeNumber(manager, w.table, w.rawEntity, w.entityId, ctx);

      await manager.getRepository(ScheduleAuditLog).insert({
        entity_type: w.table,
        entity_id: w.entityId ?? 0,
        employee_number: employeeNumber,
        action: w.action,
        register: typeof snapshot.register === 'string' ? snapshot.register : null,
        event_date: toDateOnly(snapshot.date) ?? toDateOnly(snapshot.start_date),
        changed_fields: w.changedFields,
        before_data: w.before,
        after_data: w.after,
        actor_employee_number: ctx?.actor?.employee_number ?? null,
        actor_name: ctx?.actor?.name ?? null,
        context: ctx?.context ?? null,
        request_id: ctx?.requestId ?? null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`No se pudo registrar auditoria (${w.action} ${w.table}#${w.entityId}): ${message}`);
      throw error;
    }
  }

  private async resolveEmployeeNumber(
    manager: EntityManager,
    table: TrackedTable,
    entity: any,
    entityId: number | null,
    ctx: AuditContext | undefined,
  ): Promise<string | null> {
    const relation = entity?.schedule;
    if (relation?.employee_number) return String(relation.employee_number);

    let scheduleId: number | null = relation?.id ?? null;
    if (scheduleId == null && entityId != null) {
      // `table` sale de TRACKED_TABLES (constante), nunca de input externo.
      const rows = await manager.query(`SELECT "scheduleId" FROM "${table}" WHERE id = $1`, [entityId]);
      scheduleId = rows?.[0]?.scheduleId ?? null;
    }
    if (scheduleId == null) return null;

    const cache = ctx?.employeeNumberBySchedule;
    if (cache?.has(scheduleId)) return cache.get(scheduleId) ?? null;

    const rows = await manager.query(`SELECT employee_number FROM employee_schedule WHERE id = $1`, [scheduleId]);
    const employeeNumber: string | null = rows?.[0]?.employee_number ?? null;
    cache?.set(scheduleId, employeeNumber);
    return employeeNumber;
  }

  private toId(value: unknown): number | null {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
  }
}
