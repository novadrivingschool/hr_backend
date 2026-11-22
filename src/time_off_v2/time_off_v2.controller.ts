import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { TimeOffV2Service } from './time_off_v2.service';
import { CreateTimeOffRequestDto } from '../time_off_request/dto/create-time_off_request.dto';

/**
 * [2026-11-19 | Javier] Flujo NUEVO del TOR. Reemplaza, para la vista admin y la del empleado, a /time-off-request
 * (que se conserva intacto como flujo original).
 *
 * `actor` = employee_number de quien actúa. hr_backend no tiene sesión propia (igual que el resto de módulos): el
 * frontend lo manda desde `data_employee`. La regla de quién puede qué se valida aquí, no en el frontend.
 */
@Controller('time-off-v2')
export class TimeOffV2Controller {
  constructor(private readonly service: TimeOffV2Service) { }

  private actor(value?: string): string {
    const v = String(value ?? '').trim();
    if (!v) throw new BadRequestException('actor (employee_number) is required');
    return v;
  }

  @Post()
  create(@Body() dto: CreateTimeOffRequestDto) {
    return this.service.create(dto);
  }

  /** Listado de la vista admin: solo los TOR de los deptos del actor (aprobador final: todos), con `permissions` por fila. */
  @Get('admin')
  list(
    @Query('actor') actor: string,
    @Query('status') status = 'Pending',
    @Query('search') search?: string,
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
    @Query('page') pageRaw?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const isDate = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
    let from = isDate(dateFrom) ? dateFrom : undefined;
    let to = isDate(dateTo) ? dateTo : undefined;
    if (from && to && from > to) [from, to] = [to, from];

    const page = Math.max(1, parseInt(pageRaw ?? '', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(limitRaw ?? '', 10) || 8));
    return this.service.listForActor(this.actor(actor), { status, search: search?.trim() || undefined, dateFrom: from, dateTo: to, page, limit });
  }

  @Get('admin/kpis')
  kpis(@Query('actor') actor: string) {
    return this.service.kpisForActor(this.actor(actor));
  }

  @Get(':id/permissions')
  permissions(@Param('id', new ParseUUIDPipe()) id: string, @Query('actor') actor: string) {
    return this.service.permissionsForTor(id, this.actor(actor));
  }

  @Patch(':id/approve')
  approve(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body('actor') actor: string,
    @Body('comments') comments: string,
    @Body('is_paid') is_paid?: boolean,
    @Body('recovery_required') recovery_required?: boolean,
  ) {
    return this.service.decide(id, this.actor(actor), true, comments, { is_paid, recovery_required });
  }

  @Patch(':id/reject')
  reject(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body('actor') actor: string,
    @Body('comments') comments: string,
  ) {
    return this.service.decide(id, this.actor(actor), false, comments);
  }

  @Patch(':id/cancel')
  cancel(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body('actor') actor: string,
    @Body('reason') reason?: string,
  ) {
    return this.service.cancel(id, this.actor(actor), reason);
  }

  @Patch(':id/reopen')
  reopen(@Param('id', new ParseUUIDPipe()) id: string, @Body('actor') actor: string) {
    return this.service.reopen(id, this.actor(actor));
  }
}
