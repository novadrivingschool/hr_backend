import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

import { HrUser } from '../common/current-user';

/**
 * Roles que pueden consultar la bitacora del Master Schedule. Mismos nombres
 * que el claim `roles` del JWT (y que `auth/hasRole` en el frontend). Los
 * mismos roles de "acceso completo" del Master Schedule + master-schedule-admin.
 * Si se cambia aqui, cambiar tambien Schedules.vue (canViewAuditLog).
 */
export const SCHEDULE_AUDIT_ALLOWED_ROLES = ['hr', 'hr-assistant', 'management', 'super-coordinator', 'master-schedule-admin'];

/** Debe ir DESPUES de HrJwtGuard, que es quien llena request.hrUser. */
@Injectable()
export class ScheduleAuditAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user: HrUser | undefined = context.switchToHttp().getRequest().hrUser;
    const allowed = !!user?.roles?.some((role) => SCHEDULE_AUDIT_ALLOWED_ROLES.includes(role));

    if (!allowed) {
      throw new ForbiddenException('No tienes permiso para ver la bitacora del Master Schedule.');
    }
    return true;
  }
}
