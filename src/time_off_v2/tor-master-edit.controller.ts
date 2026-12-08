import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { PermissionGuard, RequirePermission } from '../common/guards/permission.guard';
import { HrUser } from '../common/current-user';
import { TorMasterEditService } from './tor-master-edit.service';
import { MasterEditTorDto } from './tor-master-edit.dto';

/**
 * Master Edit TOR (sección IT). A diferencia de /time-off-v2 (que confía en el `actor` que manda el frontend),
 * aquí la identidad sale SOLO del JWT (HrJwtGuard) y el acceso lo decide el permiso `it_tor_master_edit`
 * de nova-one-backend (PermissionGuard). Edita cualquier TOR en cualquier estado, sin etapas ni correos.
 */
@Controller('time-off-master-edit')
@UseGuards(HrJwtGuard, PermissionGuard)
@RequirePermission('it_tor_master_edit')
export class TorMasterEditController {
  constructor(private readonly service: TorMasterEditService) { }

  @Get()
  list(
    @Query('status') status?: string,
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
    const limit = Math.min(50, Math.max(1, parseInt(limitRaw ?? '', 10) || 10));
    return this.service.list({ status: status?.trim() || undefined, search: search?.trim() || undefined, dateFrom: from, dateTo: to, page, limit });
  }

  @Get(':id')
  findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.findOne(id);
  }

  @Patch(':id')
  update(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: MasterEditTorDto, @Req() req: { hrUser: HrUser }) {
    return this.service.update(id, dto, req.hrUser);
  }
}
