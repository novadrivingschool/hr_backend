import { ScheduleAuditAction } from './schedule-audit-log.entity';

/** Tablas que audita ScheduleAuditSubscriber. Constante: tambien se interpola en SQL. */
export const TRACKED_TABLES = ['schedule_event', 'fixed_schedule'] as const;
export type TrackedTable = (typeof TRACKED_TABLES)[number];

export function isTrackedTable(tableName: string): tableName is TrackedTable {
  return (TRACKED_TABLES as readonly string[]).includes(tableName);
}

/** Campos que cambian siempre o no aportan: no cuentan como "cambio" ni se listan. */
const IGNORED_FIELDS = new Set(['created_at', 'updated_at', 'schedule']);

export function isIgnoredField(field: string): boolean {
  return IGNORED_FIELDS.has(field);
}

/**
 * Copia serializable de una entidad: Date -> ISO, relacion `schedule` -> schedule_id,
 * sin funciones ni undefined. Es lo que se guarda en before_data / after_data.
 */
export function buildSnapshot(entity: unknown): Record<string, unknown> {
  if (!entity || typeof entity !== 'object') return {};

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entity as Record<string, unknown>)) {
    if (typeof value === 'function') continue;
    if (key === 'schedule') {
      const rel = value as { id?: number } | null | undefined;
      out.schedule_id = rel?.id ?? null;
      continue;
    }
    out[key] = value instanceof Date ? value.toISOString() : value;
  }
  return JSON.parse(JSON.stringify(out));
}

/** 'YYYY-MM-DD' a partir de un string de fecha/timestamp, o null. */
export function toDateOnly(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? match[1] : null;
}

function approvalCount(snapshot: Record<string, unknown> | null | undefined): number {
  return (snapshot?.approval_1 ? 1 : 0) + (snapshot?.approval_2 ? 1 : 0);
}

/**
 * Un UPDATE cuyos unicos cambios son approval_1/approval_2 se reporta como
 * APPROVE (suma aprobaciones) o UNAPPROVE (quita); el resto es UPDATE.
 */
export function classifyUpdate(
  changedFields: string[],
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): ScheduleAuditAction {
  const onlyApprovals =
    changedFields.length > 0 &&
    changedFields.every((field) => field === 'approval_1' || field === 'approval_2');

  if (!onlyApprovals) return 'UPDATE';

  const delta = approvalCount(after) - approvalCount(before);
  if (delta > 0) return 'APPROVE';
  if (delta < 0) return 'UNAPPROVE';
  return 'UPDATE';
}
