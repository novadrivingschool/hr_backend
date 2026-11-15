import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';

import { HrUser } from '../common/current-user';
import { PETTY_CASH_EC_AUDIT_ALLOWED_ROLES } from './petty-cash-ecuador.constants';

/**
 * Solo hr / management / it pueden consultar la bitácora. Debe ir DESPUÉS de
 * HrJwtGuard (que llena request.hrUser). Un intento denegado queda registrado
 * como acción DENIED.
 */
@Injectable()
export class PettyCashEcuadorAuditAccessGuard implements CanActivate {
  constructor(private readonly dataSource: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user: HrUser | undefined = req.hrUser;
    const allowed = !!user?.roles?.some((role) => PETTY_CASH_EC_AUDIT_ALLOWED_ROLES.includes(role));
    if (allowed) return true;

    try {
      await this.dataSource.query(
        `INSERT INTO "petty_cash_ecuador_audit_log"
           ("action","reason","actor_employee_number","actor_name","actor_roles","ip","user_agent","context","request_id")
         VALUES ('DENIED', $1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
        [
          'Intento de consultar la bitácora sin rol autorizado',
          user?.employee_number ?? null,
          user ? `${user.name} ${user.last_name}`.trim() : null,
          JSON.stringify(user?.roles ?? []),
          String(req.headers?.['x-forwarded-for'] ?? req.ip ?? '').split(',')[0].trim().slice(0, 64) || null,
          String(req.headers?.['user-agent'] ?? '').slice(0, 500) || null,
          `${req.method} ${String(req.originalUrl ?? req.url ?? '').split('?')[0]}`.slice(0, 255),
          randomUUID(),
        ],
      );
    } catch {
      // La bitácora nunca debe convertir un 403 en un 500.
    }
    throw new ForbiddenException('No tienes permiso para ver la bitácora de Petty Cash Ecuador.');
  }
}
