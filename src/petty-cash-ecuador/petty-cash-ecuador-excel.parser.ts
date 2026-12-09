import { Workbook } from 'exceljs';
import {
  IMPORT_MAX_ROWS,
  INVOICE_NUMBER_REGEX,
  VOUCHER_TYPES,
  VOUCHER_TYPE_LABELS,
  VoucherType,
} from './petty-cash-ecuador.constants';

/**
 * Parser del Excel de Petty Cash Ecuador. Lógica pura (sin BD): lee el .xlsx,
 * normaliza fechas/montos/tipo de comprobante y devuelve filas con sus errores.
 * El servicio agrega la detección de duplicados y la verificación de saldo.
 */

export interface ParsedImportRow {
  /** Número de fila en la hoja de Excel. */
  row: number;
  entry_date: string | null;
  detail: string;
  credit: number;
  debit: number;
  voucher_type: VoucherType | null;
  voucher_number: string | null;
  zoho_registration_number: string | null; // 2026-12-09 Javier: Zoho Registration No. (opcional)
  excel_balance: number | null;
  errors: string[];
  warnings: string[];
}

const MONTHS: Record<string, number> = {
  ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12,
};

/** minúsculas, sin tildes, sin símbolos (N° -> "n"), espacios colapsados. */
export function normalizeHeader(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[°º.]/g, '')
    .replace(/[^a-z0-9#]+/g, ' ')
    .trim();
}

const pad = (n: number) => String(n).padStart(2, '0');

function isValidYmd(y: number, m: number, d: number): boolean {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** `11-ago-2026`, `11/08/2026`, `2026-08-11` -> `2026-08-11`; null si no se entiende. */
export function parseDateText(text: string): string | null {
  const t = text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

  let m = t.match(/^(\d{1,2})[-\/. ]([a-z]{3,})\.?[-\/. ](\d{2,4})$/);
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3)];
    let y = Number(m[3]);
    if (m[3].length === 2) y += 2000;
    const d = Number(m[1]);
    return mon && isValidYmd(y, mon, d) ? `${y}-${pad(mon)}-${pad(d)}` : null;
  }
  m = t.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/);
  if (m) {
    const d = Number(m[1]);
    const mon = Number(m[2]);
    const y = Number(m[3]);
    return isValidYmd(y, mon, d) ? `${y}-${pad(mon)}-${pad(d)}` : null;
  }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[t ].*)?$/);
  if (m) {
    const y = Number(m[1]);
    const mon = Number(m[2]);
    const d = Number(m[3]);
    return isValidYmd(y, mon, d) ? `${y}-${pad(mon)}-${pad(d)}` : null;
  }
  return null;
}

/**
 * Monto -> number|null (vacío = null; no entendible = NaN).
 * `$5.000,00` -> 5000 · `50,41` -> 50.41 · `5,000.00` -> 5000 · `50.41` -> 50.41
 */
export function parseMoney(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : NaN;

  let s = String(value).replace(/usd|\$|\s/gi, '');
  if (s === '' || s === '-') return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  }
  if (!/^[\d.,]+$/.test(s)) return NaN;

  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    const decimalSep = lastComma > lastDot ? ',' : '.';
    const thousandsSep = decimalSep === ',' ? '.' : ',';
    normalized = s.split(thousandsSep).join('').replace(decimalSep, '.');
  } else if (lastComma >= 0) {
    normalized = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (lastDot >= 0) {
    normalized = /^\d{1,3}(\.\d{3})+$/.test(s) ? s.replace(/\./g, '') : s;
  } else {
    normalized = s;
  }
  const n = Number(normalized);
  if (!Number.isFinite(n)) return NaN;
  const rounded = Math.round(n * 100) / 100;
  return negative ? -rounded : rounded;
}

/** Texto de la hoja ("Factura", "Saldo inicial", código del enum...) -> tipo. */
export function parseVoucherTypeText(text: string): VoucherType | null {
  const raw = text.trim();
  if ((VOUCHER_TYPES as readonly string[]).includes(raw.toUpperCase())) return raw.toUpperCase() as VoucherType;
  const n = normalizeHeader(raw);
  for (const type of VOUCHER_TYPES) {
    if (normalizeHeader(VOUCHER_TYPE_LABELS[type]) === n) return type;
  }
  if (/^factura/.test(n)) return 'INVOICE';
  if (/^recibo/.test(n)) return 'PAYMENT_RECEIPT';
  if (/^captura/.test(n)) return 'SCREENSHOT';
  if (/^nota de venta/.test(n)) return 'SALES_NOTE';
  if (/^comprobante interno/.test(n)) return 'INTERNAL_VOUCHER';
  if (/^comprobante (de )?banco/.test(n)) return 'BANK_VOUCHER'; // 2026-12-07 Javier
  if (/^(sin comprobante|sin documento|vale)/.test(n)) return 'NO_VOUCHER';
  return null;
}

/**
 * Sin inferencia: si la hoja no trae TIPO COMPROBANTE / N° COMPROBANTE no se deduce nada del DETALLE.
 * (Antes se adivinaba "Factura" a partir del texto; Javier pidio que los campos se respeten tal cual.)
 */
export function inferVoucher(_detail: string, _isCredit: boolean): { type: VoucherType | null; number: string | null } {
  return { type: null, number: null };
}

// ── Lectura del workbook ──────────────────────────────────────────────────────

type ColKey = 'fecha' | 'detalle' | 'credito' | 'debito' | 'saldo' | 'tipo' | 'numero' | 'zoho';

function mapHeader(norm: string): ColKey | null {
  if (norm === 'fecha') return 'fecha';
  if (norm === 'detalle' || norm === 'descripcion' || norm === 'concepto') return 'detalle';
  if (norm === 'credito' || norm === 'deposito') return 'credito'; // 2026-11-19 Javier: DEPOSITO es el termino nuevo; CREDITO se sigue aceptando
  if (norm === 'debito' || norm === 'gasto') return 'debito'; // 2026-11-19 Javier: GASTO es el termino nuevo; DEBITO se sigue aceptando
  if (norm === 'saldo') return 'saldo';
  if (/^tipo\b/.test(norm)) return 'tipo';
  if (/zoho/.test(norm)) return 'zoho'; // 2026-12-09 Javier
  if (/comprobante/.test(norm) && /^(n|no|num|numero|nro)\b/.test(norm)) return 'numero';
  return null;
}

/** Valor primitivo de una celda de exceljs (fórmulas, rich text, hipervínculos, fechas). */
function cellPrimitive(value: any): string | number | Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'object') {
    if ('result' in value) return cellPrimitive(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((r: any) => r.text).join('');
    if ('text' in value) return String(value.text);
    if ('error' in value) return null;
    return null;
  }
  return value;
}

export interface ParsedWorkbook {
  rows: ParsedImportRow[];
}

export class ImportFileError extends Error {}

export async function parseWorkbookBuffer(buffer: Buffer): Promise<ParsedWorkbook> {
  const wb = new Workbook();
  try {
    await wb.xlsx.load(buffer as any);
  } catch {
    throw new ImportFileError('The file is not a valid .xlsx workbook');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw new ImportFileError('The workbook has no sheets');

  // Encabezado: primera fila (de las 10 primeras) que tenga FECHA y DETALLE.
  let headerRow = 0;
  const cols: Partial<Record<ColKey, number>> = {};
  for (let r = 1; r <= Math.min(10, ws.rowCount) && !headerRow; r++) {
    const found: Partial<Record<ColKey, number>> = {};
    ws.getRow(r).eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const key = mapHeader(normalizeHeader(cellPrimitive(cell.value)));
      if (key && found[key] === undefined) found[key] = colNumber;
    });
    if (found.fecha && found.detalle) {
      headerRow = r;
      Object.assign(cols, found);
    }
  }
  if (!headerRow) throw new ImportFileError('Header row not found (expected columns FECHA and DETALLE)');
  if (!cols.credito && !cols.debito) throw new ImportFileError('Columns DEPÓSITO and/or GASTO (or CRÉDITO/DÉBITO) are required');

  const rows: ParsedImportRow[] = [];
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (k: ColKey) => (cols[k] ? cellPrimitive(row.getCell(cols[k]!).value) : null);

    const rawDate = get('fecha');
    const rawDetail = get('detalle');
    const rawCredit = get('credito');
    const rawDebit = get('debito');
    const rawBalance = get('saldo');
    const rawType = get('tipo');
    const rawNumber = get('numero');
    const rawZoho = get('zoho');

    const isEmpty = [rawDate, rawDetail, rawCredit, rawDebit, rawBalance, rawType, rawNumber, rawZoho].every(
      (v) => v === null || String(v).trim() === '',
    );
    if (isEmpty) continue;
    if (rows.length >= IMPORT_MAX_ROWS) {
      throw new ImportFileError(`The file exceeds the limit of ${IMPORT_MAX_ROWS} rows`);
    }

    const errors: string[] = [];
    const warnings: string[] = [];

    let entry_date: string | null = null;
    if (rawDate instanceof Date) entry_date = rawDate.toISOString().slice(0, 10);
    else if (rawDate !== null && String(rawDate).trim() !== '') {
      entry_date = parseDateText(String(rawDate));
      if (!entry_date) errors.push(`Invalid date "${String(rawDate)}"`);
    } else errors.push('Date is required');

    const detail = rawDetail === null ? '' : String(rawDetail).replace(/\s+/g, ' ').trim();
    if (!detail) errors.push('Detail is required');
    else if (detail.length > 500) errors.push('Detail exceeds 500 characters');

    const credit = parseMoney(rawCredit);
    const debit = parseMoney(rawDebit);
    const balance = parseMoney(rawBalance);
    if (Number.isNaN(credit)) errors.push(`Invalid deposit "${String(rawCredit)}"`);
    if (Number.isNaN(debit)) errors.push(`Invalid expense "${String(rawDebit)}"`);
    if (Number.isNaN(balance)) warnings.push(`Invalid balance "${String(rawBalance)}" (ignored)`);
    if ((credit ?? 0) < 0 || (debit ?? 0) < 0) errors.push('Amounts cannot be negative');
    const c = credit && !Number.isNaN(credit) ? credit : 0;
    const d = debit && !Number.isNaN(debit) ? debit : 0;
    if (!Number.isNaN(credit) && !Number.isNaN(debit)) {
      if (c > 0 && d > 0) errors.push('A row cannot have both deposit and expense');
      if (c === 0 && d === 0) errors.push('Deposit or expense amount is required');
    }
    if (c > 9999999999.99 || d > 9999999999.99) errors.push('Amount exceeds the maximum allowed');

    // Tipo / número: columnas explícitas mandan; si no, se deducen del DETALLE.
    const inferred = inferVoucher(detail, c > 0);
    let voucher_type: VoucherType | null = inferred.type;
    let voucher_number: string | null = inferred.number;
    if (rawType !== null && String(rawType).trim() !== '') {
      const parsed = parseVoucherTypeText(String(rawType));
      if (parsed) voucher_type = parsed;
      else errors.push(`Unknown voucher type "${String(rawType)}"`);
    }
    if (rawNumber !== null && String(rawNumber).trim() !== '') {
      voucher_number = String(rawNumber).trim().slice(0, 50);
    }
    if (voucher_type === 'INVOICE' && voucher_number && !INVOICE_NUMBER_REGEX.test(voucher_number)) {
      errors.push(`Invalid invoice number "${voucher_number}" (expected 001-100-000000000)`);
    }

    rows.push({
      row: r,
      entry_date,
      detail,
      credit: c,
      debit: d,
      voucher_type,
      voucher_number,
      zoho_registration_number: rawZoho !== null && String(rawZoho).trim() !== '' ? String(rawZoho).trim().slice(0, 50) : null,
      excel_balance: balance === null || Number.isNaN(balance) ? null : balance,
      errors,
      warnings,
    });
  }

  if (rows.length === 0) throw new ImportFileError('The file has no data rows');
  return { rows };
}
