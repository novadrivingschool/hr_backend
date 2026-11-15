import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';

import { auditStorage, decodeActor } from './audit-context';

/**
 * Abre el contexto de auditoria del request (actor, request_id, endpoint).
 * Se registra con app.use() en main.ts, antes de cualquier controller.
 */
export function auditContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];

  auditStorage.run(
    {
      actor: decodeActor(req.headers?.authorization),
      requestId: randomUUID(),
      context: `${req.method} ${path}`.slice(0, 255),
      employeeNumberBySchedule: new Map(),
    },
    () => next(),
  );
}
