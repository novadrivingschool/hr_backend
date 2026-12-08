/** Constantes compartidas del módulo Petty Cash Ecuador (hr_backend). */

export const PETTY_CASH_EC_PERMISSION = 'hr_petty_cash_ecuador';

/** Roles que pueden consultar la bitácora (mismos nombres que el claim `roles` del JWT). */
export const PETTY_CASH_EC_AUDIT_ALLOWED_ROLES = ['hr', 'management', 'it'];

/** Prefijo de S3 — debe coincidir con PETTY_CASH_EC_S3_ROOT en aws_services_backend. */
export const PETTY_CASH_EC_S3_ROOT = 'petty-cash-ecuador';
/** Máximo de comprobantes por movimiento — debe coincidir con aws_services_backend. */
export const PETTY_CASH_EC_MAX_FILES = 5;

export const VOUCHER_TYPES = [
  'INVOICE',
  'PAYMENT_RECEIPT',
  'SCREENSHOT',
  'SALES_NOTE',
  'INTERNAL_VOUCHER',
  'BANK_VOUCHER', // 2026-12-07 Javier: Comprobante banco
  'NO_VOUCHER',
] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];

/** Etiquetas en español para Excel (export/template) — el importer las acepta de vuelta. */
export const VOUCHER_TYPE_LABELS: Record<VoucherType, string> = {
  INVOICE: 'Factura',
  PAYMENT_RECEIPT: 'Recibo de pago',
  SCREENSHOT: 'Captura de pantalla',
  SALES_NOTE: 'Nota de Venta',
  INTERNAL_VOUCHER: 'Comprobante Interno',
  BANK_VOUCHER: 'Comprobante banco',
  NO_VOUCHER: 'Sin comprobante',
};

export const ENTRY_STATUSES = ['ACTIVE', 'VOIDED'] as const;
export type EntryStatus = (typeof ENTRY_STATUSES)[number];

export const ENTRY_SOURCES = ['MANUAL', 'IMPORT'] as const;
export type EntrySource = (typeof ENTRY_SOURCES)[number];

export const AUDIT_ACTIONS = [
  'CREATE',
  'UPDATE',
  'VOID',
  'IMPORT',
  'EXPORT',
  'FILE_UPLOAD',
  'FILE_DELETE',
  'FILE_VIEW',
  'DENIED',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Formato de factura ecuatoriana: 001-100-000021341 */
export const INVOICE_NUMBER_REGEX = /^\d{3}-\d{3}-\d{9}$/;

/** Límites del importador. */
export const IMPORT_MAX_ROWS = 2000;
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

/** numeric(12,2) */
export const MAX_AMOUNT = 9999999999.99;
