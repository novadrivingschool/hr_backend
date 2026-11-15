import { AsyncLocalStorage } from 'async_hooks';
import * as jwt from 'jsonwebtoken';

/**
 * Contexto de auditoria por request. Se llena en AuditContextMiddleware y lo
 * lee ScheduleAuditSubscriber, de modo que CUALQUIER servicio que toque el
 * Master Schedule (absence, time_off, bulk...) queda atribuido al usuario sin
 * tener que pasar el usuario por cada firma de metodo.
 */
export interface AuditActor {
  employee_number: string;
  name: string;
}

export interface AuditContext {
  actor: AuditActor | null;
  requestId: string;
  /** "POST /employee-schedule/bulk" */
  context: string;
  /** Cache scheduleId -> employee_number para no repetir queries dentro del request. */
  employeeNumberBySchedule: Map<number, string | null>;
}

export const auditStorage = new AsyncLocalStorage<AuditContext>();

export function getAuditContext(): AuditContext | undefined {
  return auditStorage.getStore();
}

/**
 * Extrae el actor del header Authorization. NUNCA lanza: la auditoria solo
 * atribuye, no autentica (la autenticacion de estos endpoints no cambia). Un
 * token ausente o invalido deja actor = null y se registra como desconocido.
 */
export function decodeActor(authorizationHeader: unknown): AuditActor | null {
  const header = typeof authorizationHeader === 'string' ? authorizationHeader : '';
  const [scheme, token] = header.split(' ');
  if (!token || String(scheme).toLowerCase() !== 'bearer') return null;

  const secret = process.env.SECRET_KEY_TOKEN;
  if (!secret) return null;

  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    const employeeNumber = String(payload.employee_number ?? payload.user_id ?? '').trim();
    if (!employeeNumber) return null;

    const name = [payload.name, payload.last_name]
      .map((part) => String(part ?? '').trim())
      .filter(Boolean)
      .join(' ');

    return { employee_number: employeeNumber, name: name || employeeNumber };
  } catch {
    return null;
  }
}
