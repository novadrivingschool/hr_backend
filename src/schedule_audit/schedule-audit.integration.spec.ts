import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';

import { EmployeeSchedule } from '../employee_schedule/entities/employee_schedule.entity';
import { FixedSchedule } from '../fixed_schedule/entities/fixed_schedule.entity';
import { CreateScheduleAuditLog1791200000000 } from '../migrations/1791200000000-CreateScheduleAuditLog';
import { RegisterEnum } from '../schedule_event/entities/register.enum';
import { ScheduleEvent } from '../schedule_event/entities/schedule_event.entity';
import { AuditContext, auditStorage } from './audit-context';
import { ScheduleAuditLog } from './schedule-audit-log.entity';
import { ScheduleAuditService } from './schedule-audit.service';
import { ScheduleAuditSubscriber } from './schedule-audit.subscriber';

/**
 * Prueba de integracion contra Postgres REAL. Se omite salvo que se defina
 * SCHEDULE_AUDIT_TEST_PG (p.ej. postgres://postgres@localhost:5432/nova_audit_test).
 *
 * ATENCION: recrea el esquema `public` de esa base (dropSchema). Por eso exige
 * que el nombre de la BD contenga "test" y nunca debe apuntar a una base real.
 * Correr con TZ=UTC (igual que `npm run start:dev`).
 */
const PG_URL = process.env.SCHEDULE_AUDIT_TEST_PG;
const describeDb = PG_URL ? describe : describe.skip;

describeDb('ScheduleAuditSubscriber + ScheduleAuditService (Postgres)', () => {
  let ds: DataSource;
  let seq = 0;

  const ctxFor = (employee_number: string, name: string, context = 'POST /employee-schedule'): AuditContext => ({
    actor: { employee_number, name },
    requestId: randomUUID(),
    context,
    employeeNumberBySchedule: new Map(),
  });
  const asUser = <T>(ctx: AuditContext, fn: () => Promise<T>): Promise<T> => auditStorage.run(ctx, fn);

  const newEmployee = async () => {
    const employee_number = `T${Date.now()}${++seq}`;
    const repo = ds.getRepository(EmployeeSchedule);
    const schedule = await repo.save(repo.create({ employee_number }));
    return { employee_number, schedule };
  };

  const rows = (employee_number: string) =>
    ds.query(
      `SELECT id::int AS id, entity_type, entity_id, employee_number, action, register,
              to_char(event_date, 'YYYY-MM-DD') AS event_date, changed_fields, before_data, after_data,
              actor_employee_number, actor_name, context, request_id
         FROM schedule_audit_log WHERE employee_number = $1 ORDER BY id`,
      [employee_number],
    );

  const eventPayload = (schedule: EmployeeSchedule, extra: Partial<ScheduleEvent> = {}) => ({
    register: RegisterEnum.WORK_SHIFT,
    date: '2026-11-10',
    start: '2026-11-10T14:00:00.000Z',
    end: '2026-11-10T22:00:00.000Z',
    location: ['Texas'],
    schedule,
    ...extra,
  });

  beforeAll(async () => {
    if (!/test/i.test(new URL(PG_URL as string).pathname)) {
      throw new Error('SCHEDULE_AUDIT_TEST_PG debe apuntar a una base cuyo nombre contenga "test"');
    }

    const base = new DataSource({
      type: 'postgres',
      url: PG_URL,
      entities: [EmployeeSchedule, FixedSchedule, ScheduleEvent],
      dropSchema: true,
      synchronize: true,
    });
    await base.initialize();
    const qr = base.createQueryRunner();
    await new CreateScheduleAuditLog1791200000000().up(qr); // prueba tambien la migracion
    await qr.release();
    await base.destroy();

    ds = new DataSource({
      type: 'postgres',
      url: PG_URL,
      entities: [EmployeeSchedule, FixedSchedule, ScheduleEvent, ScheduleAuditLog],
      synchronize: false,
    });
    await ds.initialize();
    new ScheduleAuditSubscriber(ds);
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('CREATE: registra quien, que, cuando y a que empleado', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);

    const saved = await asUser(ctxFor('1001', 'Ana Perez'), () => repo.save(repo.create(eventPayload(schedule))));

    const [row, ...rest] = await rows(employee_number);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      entity_type: 'schedule_event',
      entity_id: saved.id,
      employee_number,
      action: 'CREATE',
      register: 'Work Shift',
      event_date: '2026-11-10',
      actor_employee_number: '1001',
      actor_name: 'Ana Perez',
      context: 'POST /employee-schedule',
      before_data: null,
    });
    expect(row.changed_fields).toEqual([]);
    expect(row.after_data).toMatchObject({ id: saved.id, location: ['Texas'], schedule_id: schedule.id, start: '2026-11-10T14:00:00.000Z' });
  });

  it('UPDATE: guarda campos cambiados con antes/despues y no ruido de updated_at', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    const created = await asUser(ctxFor('1001', 'Ana Perez'), () => repo.save(repo.create(eventPayload(schedule))));

    await asUser(ctxFor('2002', 'Luis Gomez', 'POST /employee-schedule/bulk'), async () => {
      const ev = await repo.findOneOrFail({ where: { id: created.id }, relations: ['schedule'] });
      Object.assign(ev, { start: '2026-11-10T15:00:00.000Z', notes: 'moved by request' });
      await repo.save(ev);
    });

    const list = await rows(employee_number);
    expect(list.map((r: any) => r.action)).toEqual(['CREATE', 'UPDATE']);
    const update = list[1];
    expect(update.changed_fields.sort()).toEqual(['notes', 'start']);
    expect(update.before_data.notes).toBeNull();
    expect(update.after_data.notes).toBe('moved by request');
    expect(update.before_data.start).toBe('2026-11-10T14:00:00.000Z');
    expect(update.before_data.schedule_id).toBe(schedule.id); // el "antes" tambien identifica el horario
    expect(update.after_data.schedule_id).toBe(schedule.id);
    expect(update.after_data.start).toBe('2026-11-10T15:00:00.000Z');
    expect(update).toMatchObject({ actor_employee_number: '2002', actor_name: 'Luis Gomez', context: 'POST /employee-schedule/bulk' });
  });

  it('un save() sin cambios reales no genera registro', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    const created = await asUser(ctxFor('1', 'A'), () => repo.save(repo.create(eventPayload(schedule))));

    await asUser(ctxFor('1', 'A'), async () => {
      const ev = await repo.findOneOrFail({ where: { id: created.id }, relations: ['schedule'] });
      // mismo patron que EmployeeScheduleService.create(): Object.assign con el mismo payload
      Object.assign(ev, { ...eventPayload(schedule), schedule });
      await repo.save(ev);
    });

    expect(await rows(employee_number)).toHaveLength(1); // solo el CREATE
  });

  it('APPROVE / UNAPPROVE se distinguen de UPDATE y resuelven el empleado sin relacion cargada', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    const created = await repo.save(repo.create(eventPayload(schedule)));
    const approval = { approved_by: 'Boss', employee_number: '77', approved_at: '2026-11-10T10:00:00.000Z' };

    await asUser(ctxFor('77', 'Boss'), async () => {
      const ev = await repo.findOneOrFail({ where: { id: created.id } }); // sin relations, como ScheduleEventService.approve
      ev.approval_1 = approval;
      await repo.save(ev);
    });
    await asUser(ctxFor('77', 'Boss'), async () => {
      const ev = await repo.findOneOrFail({ where: { id: created.id } });
      ev.approval_1 = null;
      await repo.save(ev);
    });

    const list = await rows(employee_number);
    expect(list.map((r: any) => r.action)).toEqual(['CREATE', 'APPROVE', 'UNAPPROVE']);
    expect(list[1].changed_fields).toEqual(['approval_1']);
    expect(list[1].after_data.approval_1).toMatchObject({ approved_by: 'Boss' });
  });

  it('DELETE via remove(): conserva la foto completa y el empleado', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    const created = await repo.save(repo.create(eventPayload(schedule, { notes: 'keep me in the log' })));

    await asUser(ctxFor('3003', 'Marta Ruiz', 'DELETE /employee-schedule/events/1'), async () => {
      const ev = await repo.findOneOrFail({ where: { id: created.id }, relations: ['schedule'] });
      await repo.remove(ev);
    });

    expect(await repo.findOneBy({ id: created.id })).toBeNull();
    const del = (await rows(employee_number)).find((r: any) => r.action === 'DELETE');
    expect(del).toMatchObject({ entity_id: created.id, actor_employee_number: '3003', actor_name: 'Marta Ruiz', after_data: null, register: 'Work Shift' });
    expect(del.before_data).toMatchObject({ id: created.id, notes: 'keep me in the log', schedule_id: schedule.id });
  });

  it('patron find(where anidado) + remove(): audita cada fila y las agrupa por request_id', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    const uuid_tor = randomUUID();
    await repo.save(
      [1, 2].map((n) =>
        repo.create(eventPayload(schedule, { register: RegisterEnum.TIME_OFF_RECOVERY, uuid_tor, date: `2026-11-1${n}` })),
      ),
    );

    const ctx = ctxFor('4004', 'Sofia', 'PATCH /time-off-request/x');
    const removed = await asUser(ctx, async () => {
      const found = await repo.find({
        where: { schedule: { id: schedule.id }, uuid_tor, register: RegisterEnum.TIME_OFF_RECOVERY },
        relations: ['schedule'],
      });
      await repo.remove(found);
      return found.length;
    });

    expect(removed).toBe(2);
    const deletes = (await rows(employee_number)).filter((r: any) => r.action === 'DELETE');
    expect(deletes).toHaveLength(2);
    expect(new Set(deletes.map((r: any) => r.request_id))).toEqual(new Set([ctx.requestId]));
  });

  it('ROLLBACK: si la transaccion falla, no queda ni el cambio ni su registro', async () => {
    const { employee_number, schedule } = await newEmployee();

    await expect(
      asUser(ctxFor('5005', 'Eva'), () =>
        ds.transaction(async (manager) => {
          const repo = manager.getRepository(ScheduleEvent);
          await repo.save(repo.create(eventPayload(schedule)));
          throw new Error('overlap detected');
        }),
      ),
    ).rejects.toThrow('overlap detected');

    expect(await rows(employee_number)).toHaveLength(0);
    expect(await ds.getRepository(ScheduleEvent).count({ where: { schedule: { id: schedule.id } } })).toBe(0);
  });

  it('sin sesion (token ausente o llamada interna) se registra con actor null en vez de fallar', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    await repo.save(repo.create(eventPayload(schedule)));

    const [row] = await rows(employee_number);
    expect(row).toMatchObject({ action: 'CREATE', actor_employee_number: null, actor_name: null, context: null, request_id: null });
  });

  it('FixedSchedule: CREATE / UPDATE / DELETE', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(FixedSchedule);
    const ctx = ctxFor('6006', 'Raul');

    const fixed = await asUser(ctx, () =>
      repo.save(
        repo.create({ weekdays: [1, 2, 3], start: '09:00', end: '17:00', register: 'Work Shift', start_date: '2026-11-01', schedule }),
      ),
    );
    await asUser(ctx, async () => {
      const f = await repo.findOneOrFail({ where: { id: fixed.id }, relations: ['schedule'] });
      f.end = '18:00';
      await repo.save(f);
    });
    await asUser(ctx, async () => {
      const f = await repo.findOneOrFail({ where: { id: fixed.id }, relations: ['schedule'] });
      await repo.remove(f);
    });

    const list = await rows(employee_number);
    expect(list.map((r: any) => [r.entity_type, r.action])).toEqual([
      ['fixed_schedule', 'CREATE'],
      ['fixed_schedule', 'UPDATE'],
      ['fixed_schedule', 'DELETE'],
    ]);
    expect(list[0].event_date).toBe('2026-11-01');
    expect(list[1].changed_fields).toEqual(['end']);
  });

  it('la bitacora es append-only (trigger): UPDATE y DELETE directos fallan', async () => {
    const { employee_number, schedule } = await newEmployee();
    const repo = ds.getRepository(ScheduleEvent);
    await repo.save(repo.create(eventPayload(schedule)));
    const [row] = await rows(employee_number);

    await expect(ds.query(`UPDATE schedule_audit_log SET action = 'UPDATE' WHERE id = $1`, [row.id])).rejects.toThrow(/append-only/);
    await expect(ds.query(`DELETE FROM schedule_audit_log WHERE id = $1`, [row.id])).rejects.toThrow(/append-only/);
  });

  describe('ScheduleAuditService.findByEmployee', () => {
    let employee_number: string;

    beforeAll(async () => {
      const e = await newEmployee();
      employee_number = e.employee_number;
      const repo = ds.getRepository(ScheduleEvent);
      const ev = await asUser(ctxFor('1001', 'Ana Perez'), () => repo.save(repo.create(eventPayload(e.schedule))));
      await asUser(ctxFor('2002', 'Luis Gomez'), async () => {
        const x = await repo.findOneOrFail({ where: { id: ev.id }, relations: ['schedule'] });
        x.notes = 'edited';
        await repo.save(x);
      });
      await asUser(ctxFor('2002', 'Luis Gomez'), async () => {
        const x = await repo.findOneOrFail({ where: { id: ev.id }, relations: ['schedule'] });
        await repo.remove(x);
      });
    });

    const service = () => new ScheduleAuditService(ds.getRepository(ScheduleAuditLog));

    it('ordena del mas reciente al mas antiguo y pagina', async () => {
      const all = await service().findByEmployee(employee_number, {});
      expect(all.total).toBe(3);
      expect(all.items.map((i) => i.action)).toEqual(['DELETE', 'UPDATE', 'CREATE']);

      const page = await service().findByEmployee(employee_number, { limit: 1, offset: 1 });
      expect(page.total).toBe(3);
      expect(page.items.map((i) => i.action)).toEqual(['UPDATE']);
    });

    it('filtra por accion, actor (numero o nombre parcial) y rango de fechas', async () => {
      expect((await service().findByEmployee(employee_number, { action: 'DELETE' })).total).toBe(1);
      expect((await service().findByEmployee(employee_number, { actor: '1001' })).total).toBe(1);
      expect((await service().findByEmployee(employee_number, { actor: 'gomez' })).total).toBe(2);
      expect((await service().findByEmployee(employee_number, { from: '2000-01-01', to: '2100-01-01' })).total).toBe(3);
      expect((await service().findByEmployee(employee_number, { from: '2099-01-01' })).total).toBe(0);
      expect((await service().findByEmployee(employee_number, { to: '2000-01-01' })).total).toBe(0);
    });

    it('los comodines LIKE del filtro actor se tratan como texto literal', async () => {
      expect((await service().findByEmployee(employee_number, { actor: '%' })).total).toBe(0);
      expect((await service().findByEmployee(employee_number, { actor: '_' })).total).toBe(0);
    });

    it('solo devuelve registros del empleado pedido', async () => {
      expect((await service().findByEmployee('NO-SUCH-EMPLOYEE', {})).total).toBe(0);
    });
  });
});
