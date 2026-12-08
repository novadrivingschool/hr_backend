import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, InternalServerErrorException, Logger, NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as moment from 'moment-timezone';
import { TimeOffRequest } from '../time_off_request/entities/time_off_request.entity';
import { CreateTimeOffRequestDto } from '../time_off_request/dto/create-time_off_request.dto';
import { StatusEnum } from '../time_off_request/enums';
import { TimeOffRequestService } from '../time_off_request/time_off_request.service';
import { pushBellNotification } from 'src/common/it-api.client';
import { TimeOffAudience, TimeOffEmailApiClient, TimeOffEmailTemplate, TimeOffRecipientObj } from './api/time-off-email.api';
import { resolveTorNotificationTargets } from './tor-notification-targets';
import { TorApproversService } from './tor-approvers.service';
import { TorAccessService, TorActor, TorPermissions } from './tor-access.service';

/**
 * [2026-11-19 | Javier] Flujo NUEVO del Time Off Request. Archivos propios, separados del módulo original
 * (`time_off_request`), que no se modifica. Misma tabla/entidad.
 *
 * La autorización vive aquí (tor-access.service.ts): Coordinator + DEPTO o lista «TOR notifications» en la etapa 1,
 * Management o Coordinator + RRHH en la etapa 2 (con ATAJO). Los supervisors ya no intervienen.
 *
 * Notificaciones (todo en segundo plano, nunca bloquea ni hace fallar la acción):
 *   crear / reabrir → empleado, Coordinator + DEPTO, Management, Coordinator RRHH y lista «TOR notifications»
 *   decisión        → empleado (correo + campana); lista y Coordinator + DEPTO (correo + campana); Management y RRHH (campana)
 *   cancelar        → empleado (correo; campana solo si cancela un aprobador); resto (campana)
 */
type DecisionEvent = 'stage1_approved' | 'stage1_rejected' | 'stage2_approved' | 'stage2_rejected';

@Injectable()
export class TimeOffV2Service {
  private readonly logger = new Logger(TimeOffV2Service.name);
  private readonly emailApi = new TimeOffEmailApiClient();

  constructor(
    @InjectRepository(TimeOffRequest) private readonly repo: Repository<TimeOffRequest>,
    private readonly approvers: TorApproversService,
    private readonly access: TorAccessService,
    /** Solo se reutiliza lectura paginada, KPIs y los eventos del Master Schedule (sin duplicar esa lógica). */
    private readonly original: TimeOffRequestService,
  ) { }

  // ───────────────────────── Crear ─────────────────────────

  async create(dto: CreateTimeOffRequestDto): Promise<TimeOffRequest> {
    try {
      const chicagoNow = moment().tz('America/Chicago');
      const request = this.repo.create({
        ...dto,
        status: StatusEnum.Pending,
        createdDate: chicagoNow.format('YYYY-MM-DD'),
        createdTime: chicagoNow.format('HH:mm:ss'),
        coordinator_approval: { approved: false, by: '' },
        hr_approval: { approved: false, by: '' },
      });
      const saved = await this.repo.save(request);

      this.notifyCreated(saved, 'created').catch((err) =>
        this.logger.warn(`[create] notifications failed (non-blocking): ${err?.message}`),
      );
      return saved;
    } catch (error: any) {
      this.logger.error('Failed to create time off request (v2)', error?.stack);
      throw new InternalServerErrorException('Error creating time off request');
    }
  }

  // ───────────────────────── Lectura (vista admin) ─────────────────────────

  /** TOR visibles para el actor (su depto; el aprobador final ve todos) con los permisos de cada uno calculados aquí. */
  async listForActor(
    actorNumber: string,
    q: { status: string; search?: string; dateFrom?: string; dateTo?: string; page: number; limit: number },
  ) {
    const actor = await this.requireActor(actorNumber);
    const depts = this.access.visibleDepartments(actor);
    if (depts === null) {
      this.logger.warn(`[listForActor] actor=${actor.employee_number} has NO departments -> sees nothing`);
      return { data: [], total: 0, page: q.page, limit: q.limit, totalPages: 1, actor: this.publicActor(actor) };
    }

    const res = await this.original.findHrByStatusDepartmentAndEmployee(
      q.status, depts, undefined, q.search, q.dateFrom, q.dateTo, q.page, q.limit,
    );
    this.logger.log(
      `[listForActor] actor=${actor.employee_number} final=${actor.isFinal} coordinator=${actor.isCoordinator} torList=${actor.inTorList} ` +
      `depts=${depts.length ? JSON.stringify(depts) : 'ALL'} status=${q.status} -> total=${res.total}`,
    );
    return {
      ...res,
      data: res.data.map((t) => ({ ...t, permissions: this.access.permissionsFor(actor, t) })),
      actor: this.publicActor(actor),
    };
  }

  async kpisForActor(actorNumber: string) {
    const actor = await this.requireActor(actorNumber);
    const depts = this.access.visibleDepartments(actor);
    // Sin departamentos no ve nada: se pide un depto que no existe para que los contadores salgan en 0.
    return this.original.getKpiCounts(depts === null ? ['__no_department__'] : depts);
  }

  /** Permisos del usuario sobre UN TOR (lo usa la vista del empleado para decidir si muestra «Cancelar»). */
  async permissionsForTor(id: string, actorNumber: string): Promise<TorPermissions> {
    const actor = await this.requireActor(actorNumber);
    return this.access.permissionsFor(actor, await this.findOrFail(id));
  }

  // ───────────────────────── Aprobar / Rechazar ─────────────────────────

  async decide(
    id: string,
    actorNumber: string,
    approved: boolean,
    comments: string,
    payment?: { is_paid?: boolean; recovery_required?: boolean },
  ): Promise<{ message: string; data: TimeOffRequest }> {
    const actor = await this.requireActor(actorNumber);
    const tor = await this.findOrFail(id);

    if (tor.status !== StatusEnum.Pending) {
      throw new ConflictException(`Time-off request ${id} is not pending (status: ${tor.status}).`);
    }
    const perms = this.access.permissionsFor(actor, tor);
    if (!perms.canDecide) {
      throw new ForbiddenException('You are not allowed to decide on this time-off request.');
    }
    if (!comments?.trim()) throw new BadRequestException('A comment is required.');

    const now = moment().tz('America/Chicago');
    const stamp = { date: now.format('YYYY-MM-DD'), time: now.format('HH:mm:ss') };
    const by = actor.fullName;

    // Decisión FINAL: etapa 2 pendiente, o ATAJO del aprobador final sobre una etapa 1 pendiente.
    const isFinalDecision = perms.pendingStage === 2 || perms.canStage2;
    let event: DecisionEvent;

    if (isFinalDecision) {
      // Respeta el historial de la etapa 1 si ya estaba aprobada; si se salta (ATAJO) la deja a nombre del aprobador final.
      if (!tor.coordinator_approval?.approved) {
        tor.coordinator_approval = { approved, by, ...stamp };
        tor.coordinator_comments = comments;
      }
      tor.hr_approval = { approved, by, ...stamp };
      tor.hr_comments = comments;
      tor.status = approved ? StatusEnum.Approved : StatusEnum.NotApproved;
      if (approved) {
        if (payment?.is_paid !== undefined) tor.is_paid = payment.is_paid;
        if (payment?.recovery_required !== undefined) tor.recovery_required = payment.recovery_required;
      }
      event = approved ? 'stage2_approved' : 'stage2_rejected';
    } else {
      tor.coordinator_approval = { approved, by, ...stamp };
      tor.coordinator_comments = comments;
      if (!approved) {
        // Rechazo en etapa 1 cierra todo: Not Approved.
        tor.hr_approval = { approved: false, by, ...stamp };
        tor.hr_comments = `Not approved in first review: ${by}`;
        tor.status = StatusEnum.NotApproved;
      }
      event = approved ? 'stage1_approved' : 'stage1_rejected';
    }

    const saved = await this.repo.save(tor);

    if (event === 'stage2_approved') {
      // Eventos del Master Schedule: misma lógica del flujo original (no se duplica).
      await (this.original as any)._createScheduleEventsFromTimeOff(saved);
    }

    this.notifyDecision(saved, event, actor).catch((err) =>
      this.logger.warn(`[decide] notifications failed (non-blocking): ${err?.message}`),
    );

    return { message: `Time-off request ${event.replace('_', ' ')} by ${by}`, data: saved };
  }

  // ───────────────────────── Cancelar / Reabrir ─────────────────────────

  async cancel(id: string, actorNumber: string, reason?: string): Promise<{ message: string; data: TimeOffRequest }> {
    const actor = await this.requireActor(actorNumber);
    const tor = await this.findOrFail(id);

    if (tor.status !== StatusEnum.Pending && tor.status !== StatusEnum.Approved) {
      throw new BadRequestException(`Cannot cancel a request with status "${tor.status}". Only Pending or Approved requests can be cancelled.`);
    }
    const perms = this.access.permissionsFor(actor, tor);
    if (!perms.canCancel) {
      throw new ForbiddenException(
        perms.isOwner ? 'You can only cancel your own request while it is Pending.' : 'You are not allowed to cancel this time-off request.',
      );
    }

    const wasApproved = tor.status === StatusEnum.Approved;
    const now = moment().tz('America/Chicago');
    tor.status = StatusEnum.Cancelled;
    tor.cancellation_info = {
      cancelled_by: actor.fullName,
      role: perms.isOwner ? 'staff' : actor.isManagement ? 'management' : actor.isHrCoordinator ? 'hr' : 'coordinator',
      reason: reason ?? '',
      date: now.format('YYYY-MM-DD'),
      time: now.format('HH:mm:ss'),
    };
    const saved = await this.repo.save(tor);

    if (wasApproved) await (this.original as any)._deleteScheduleEventsFromTimeOff(saved);

    this.notifyCancelled(saved, actor, perms.isOwner).catch((err) =>
      this.logger.warn(`[cancel] notifications failed (non-blocking): ${err?.message}`),
    );
    return { message: `Time-off request cancelled by ${actor.fullName}`, data: saved };
  }

  async reopen(id: string, actorNumber: string): Promise<{ message: string; data: TimeOffRequest }> {
    const actor = await this.requireActor(actorNumber);
    const tor = await this.findOrFail(id);

    if (tor.status !== StatusEnum.NotApproved && tor.status !== StatusEnum.Cancelled) {
      throw new BadRequestException(`Cannot reopen a request with status "${tor.status}". Only Not Approved or Cancelled requests can be reopened.`);
    }
    if (!this.access.permissionsFor(actor, tor).canReopen) {
      throw new ForbiddenException('You are not allowed to reopen this time-off request.');
    }

    tor.status = StatusEnum.Pending;
    tor.coordinator_approval = { approved: false, by: '', date: '', time: '' };
    tor.hr_approval = { approved: false, by: '', date: '', time: '' };
    tor.coordinator_comments = '';
    tor.hr_comments = '';
    tor.cancellation_info = null;
    const saved = await this.repo.save(tor);

    // Mismos destinatarios y templates que «Al crear».
    this.notifyCreated(saved, 'reopened', actor).catch((err) =>
      this.logger.warn(`[reopen] notifications failed (non-blocking): ${err?.message}`),
    );
    return { message: `Time-off request reopened by ${actor.fullName}`, data: saved };
  }

  // ───────────────────────── Helpers ─────────────────────────

  private async requireActor(employeeNumber: string): Promise<TorActor> {
    const actor = await this.access.getActor(employeeNumber);
    if (!actor) throw new ForbiddenException('Unknown or inactive employee.');
    return actor;
  }

  private async findOrFail(id: string): Promise<TimeOffRequest> {
    const tor = await this.repo.findOne({ where: { id } });
    if (!tor) throw new NotFoundException(`Time-off request with ID ${id} not found`);
    return tor;
  }

  private publicActor(a: TorActor) {
    return { employee_number: a.employee_number, isFinal: a.isFinal, isCoordinator: a.isCoordinator, inTorList: a.inTorList };
  }

  /** Destinatarios del TOR agrupados; cada persona sale UNA sola vez (coordinator > management > RRHH) y sin el solicitante ni quien actúa. */
  private async resolveGroups(saved: TimeOffRequest, excludeNumbers: string[], excludeEmails: string[] = []) {
    const requester = String(saved.employee_data?.employee_number ?? '');
    const [registered, approvers] = await Promise.all([
      resolveTorNotificationTargets('hr'),
      this.approvers.resolveForCreate(saved.employee_data?.multi_department ?? []),
    ]);
    const skip = new Set([requester, ...excludeNumbers].map(String));
    // Un solo correo por PERSONA: además de por employee_number se evita repetir el mismo buzón (nova_email) entre grupos
    // y se excluye el correo del solicitante y de quien actúa (p. ej. un registro duplicado con el mismo correo).
    const email = (o: TimeOffRecipientObj) => String(o.nova_email ?? '').trim().toLowerCase();
    const skipEmails = new Set([saved.employee_data?.nova_email, ...excludeEmails].map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean));
    const seen = new Set<string>();
    const seenEmails = new Set<string>();
    const pick = (list: TimeOffRecipientObj[]) => list.filter((o) => {
      const n = String(o.employee_number ?? '');
      const e = email(o);
      if (!n || skip.has(n) || seen.has(n)) return false;
      if (e && (skipEmails.has(e) || seenEmails.has(e))) return false;
      seen.add(n);
      if (e) seenEmails.add(e);
      return true;
    });
    const coordinators = pick(approvers.coordinators);
    const management = pick(approvers.management);
    const hr = pick(approvers.hrCoordinators);
    const approverEmails = new Set([...coordinators, ...management, ...hr].map((o) => String(o.nova_email).trim().toLowerCase()));
    // Lista «TOR notifications»: solo quienes comparten algún DEPTO con el solicitante (no toda la lista)
    const listaScoped = await this.approvers.filterByDepartments(registered.objects, saved.employee_data?.multi_department ?? []);
    const scopedNumbers = new Set(listaScoped.map((o) => String(o.employee_number ?? '')));
    const lista = listaScoped.filter((o) => {
      const n = String(o.employee_number ?? '');
      return o.nova_email && !skip.has(n) && !skipEmails.has(email(o)) && !approverEmails.has(email(o));
    });
    return { coordinators, management, hr, lista, listaNumbers: registered.numbers.filter((n) => scopedNumbers.has(String(n)) && !skip.has(String(n))) };
  }

  private requesterName(t: TimeOffRequest): string {
    return `${t.employee_data?.name ?? ''} ${t.employee_data?.last_name ?? ''}`.trim() || t.employee_data?.employee_number || 'An employee';
  }

  private async sendObjects(list: TimeOffRecipientObj[], templateName: TimeOffEmailTemplate, formData: unknown, audience: TimeOffAudience, reopened = false) {
    return list.length ? this.emailApi.sendByObjects({ recipientsObjects: list, templateName, formData, audience, reopened }) : null;
  }

  private async bell(input: { type: string; title: string; message: string; link: string; source_id: string; recipients: string[] }) {
    const recipients = [...new Set(input.recipients.filter(Boolean).map(String))];
    if (!recipients.length) return;
    await pushBellNotification({ category: 'time_off_request', ...input, recipients });
  }

  private logFailures(ctx: string, labels: string[], results: PromiseSettledResult<unknown>[]) {
    results.forEach((r, i) => {
      if (r.status === 'rejected') this.logger.warn(`[${ctx}] ${labels[i]} failed: ${(r.reason as any)?.message ?? r.reason}`);
    });
  }

  // ───────────────────────── Notificaciones ─────────────────────────

  /** Al CREAR y al REABRIR: mismos destinatarios y templates. */
  private async notifyCreated(saved: TimeOffRequest, kind: 'created' | 'reopened', actor?: TorActor): Promise<void> {
    const g = await this.resolveGroups(saved, actor ? [actor.employee_number] : [], actor ? [actor.email] : []);
    const staffEmail = saved.employee_data?.nova_email;
    const approverNumbers = [...g.coordinators, ...g.management, ...g.hr].map((o) => String(o.employee_number));

    const results = await Promise.allSettled([
      staffEmail ? this.emailApi.sendByEmails({ recipients: [staffEmail], templateName: 'staff_submitted', formData: saved, audience: 'staff', reopened: kind === 'reopened' }) : null,
      this.sendObjects(g.coordinators, 'coordinator_created', saved, 'coordinator', kind === 'reopened'),
      this.sendObjects(g.management, 'management_created', saved, 'management', kind === 'reopened'),
      this.sendObjects(g.hr, 'hr_created', saved, 'hr', kind === 'reopened'),
      this.sendObjects(g.lista, 'created_notification', saved, 'tor_list', kind === 'reopened'),
      this.bell({
        type: kind,
        title: kind === 'created' ? 'New Time Off Request' : 'Time Off Request Reopened',
        message: `${this.requesterName(saved)} ${kind === 'created' ? 'requested' : 'reopened'} ${saved.requestType} (${saved.dateOrRange})`,
        link: `/time-off-request-admin?request=${saved.id}`,
        source_id: saved.id,
        recipients: [...approverNumbers, ...g.listaNumbers],
      }),
    ]);
    this.logFailures(`notify ${kind}`, ['staff email', 'coordinators email', 'management email', 'RRHH email', 'TOR-list email', 'bell'], results);
  }

  /** Aprobación / rechazo de etapa 1 o 2 (incluye el ATAJO). */
  private async notifyDecision(saved: TimeOffRequest, event: DecisionEvent, actor: TorActor): Promise<void> {
    const g = await this.resolveGroups(saved, [actor.employee_number], [actor.email]);
    const staffEmail = saved.employee_data?.nova_email;
    const approved = event.endsWith('approved');
    const stage2 = event.startsWith('stage2');
    const by = actor.fullName;

    const staffTpl = `time_off_staff_${event}` as TimeOffEmailTemplate;
    const approverTpl = `time_off_approver_${event}` as TimeOffEmailTemplate;

    const staffMsg = stage2
      ? (approved ? `Your ${saved.requestType} request (${saved.dateOrRange}) has been fully approved by ${by}.` : `Your ${saved.requestType} request (${saved.dateOrRange}) was not approved by ${by}.`)
      : (approved ? `Your ${saved.requestType} request (${saved.dateOrRange}) was approved by ${by}. Awaiting final approval.` : `Your ${saved.requestType} request (${saved.dateOrRange}) was not approved by ${by}.`);
    const staffTitle = approved ? (stage2 ? 'Time Off Request Approved' : 'Time Off Request: First Review Approved') : 'Time Off Request Not Approved';

    const results = await Promise.allSettled([
      staffEmail ? this.emailApi.sendByEmails({ recipients: [staffEmail], templateName: staffTpl, formData: saved, audience: 'staff' }) : null,
      // Coordinator + DEPTO y lista «TOR notifications»: correo (salvo quien decidió), cada grupo con su etiqueta en el asunto.
      this.sendObjects(g.coordinators, approverTpl, saved, 'coordinator'),
      this.sendObjects(g.lista, approverTpl, saved, 'tor_list'),
      // Empleado: campana.
      this.bell({
        type: event, title: staffTitle, message: staffMsg,
        link: `/time-off-request?request=${saved.id}`, source_id: saved.id,
        recipients: [String(saved.employee_data?.employee_number ?? '')],
      }),
      // Lista, Coordinator, Management y RRHH: campana.
      this.bell({
        type: event,
        title: `Time Off Request ${approved ? (stage2 ? 'Approved' : 'First Review Approved') : 'Not Approved'}`,
        message: `${this.requesterName(saved)}: ${saved.requestType} (${saved.dateOrRange}) ${approved ? 'approved' : 'not approved'} by ${by}`,
        link: `/time-off-request-admin?request=${saved.id}`, source_id: saved.id,
        recipients: [...g.coordinators, ...g.management, ...g.hr].map((o) => String(o.employee_number)).concat(g.listaNumbers),
      }),
    ]);
    this.logFailures(`notify ${event}`, ['staff email', 'coordinators email', 'TOR-list email', 'staff bell', 'approvers bell'], results);
  }

  /** Cancelación: correo al empleado siempre; campana al empleado solo si cancela un aprobador; campana al resto. */
  private async notifyCancelled(saved: TimeOffRequest, actor: TorActor, byOwner: boolean): Promise<void> {
    const g = await this.resolveGroups(saved, [actor.employee_number], [actor.email]);
    const staffEmail = saved.employee_data?.nova_email;
    const owner = String(saved.employee_data?.employee_number ?? '');

    const results = await Promise.allSettled([
      staffEmail ? this.emailApi.sendByEmails({ recipients: [staffEmail], templateName: 'time_off_staff_cancelled', formData: saved, audience: 'staff' }) : null,
      byOwner ? null : this.bell({
        type: 'cancelled', title: 'Time Off Request Cancelled',
        message: `Your ${saved.requestType} request (${saved.dateOrRange}) was cancelled by ${actor.fullName}.`,
        link: `/time-off-request?request=${saved.id}`, source_id: saved.id, recipients: [owner],
      }),
      this.bell({
        type: 'cancelled', title: 'Time Off Request Cancelled',
        message: `${this.requesterName(saved)}: ${saved.requestType} (${saved.dateOrRange}) cancelled by ${actor.fullName}`,
        link: `/time-off-request-admin?request=${saved.id}`, source_id: saved.id,
        recipients: [...g.coordinators, ...g.management, ...g.hr].map((o) => String(o.employee_number)).concat(g.listaNumbers),
      }),
    ]);
    this.logFailures('notify cancelled', ['staff email', 'staff bell', 'approvers bell'], results);
  }
}
