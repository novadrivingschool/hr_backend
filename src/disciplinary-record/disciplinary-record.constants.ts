/**
 * Catálogos del módulo Disciplinary Records (Disciplinary Processes: EPN / Coaching Session /
 * Service Complaint). Se guardan como códigos estables en BD; las etiquetas
 * viven en el front (utils/DisciplinaryRecord/disciplinaryRecordCatalogs.js).
 * Si se agrega/quita un valor, actualizar también el CHECK de la migración y el front.
 */
export const DOCUMENT_TYPES = ['EPN', 'COACHING_SESSION', 'SERVICE_COMPLAINT'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const CATEGORIES = [
  'ATTENDANCE_PUNCTUALITY',
  'PERFORMANCE',
  'POLICY_COMPLIANCE',
  'CUSTOMER_SERVICE',
  'COMMUNICATION',
  'PROFESSIONAL_CONDUCT',
  'WORK_PROCEDURES',
  'OTHER',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const ACKNOWLEDGEMENT_STATUSES = [
  'PENDING_SIGNATURE',
  'SIGNED',
  'EMPLOYEE_DECLINED_TO_SIGN',
  'NOT_REQUIRED',
] as const;
export type AcknowledgementStatus = (typeof ACKNOWLEDGEMENT_STATUSES)[number];

export const FOLLOW_UP_STATUSES = ['PENDING', 'IN_PROGRESS', 'COMPLETED'] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];

/** Prefijo de S3 — debe coincidir con DISCIPLINARY_RECORD_S3_ROOT en aws_services_backend. */
export const S3_ROOT = 'disciplinary-records';
/** Máximo de archivos por registro — debe coincidir con MAX_FILES_PER_DISCIPLINARY_RECORD en aws_services_backend. */
export const MAX_FILES = 5;
