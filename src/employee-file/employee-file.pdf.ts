import PDFDocument = require('pdfkit');
import { EmployeeFilePdfData, KV, PdfModule, PdfRecord, PdfSection } from './employee-file.types';

/**
 * PDF del expediente (Employee File) con formato de expediente clásico: tipografía serif, encabezado institucional
 * en cada página, secciones numeradas con romanos, tablas con bordes y bloque de firmas al final.
 * Fuentes estándar de PDF (Times): solo cubren Latin-1; cualquier otro carácter se imprime como "?" para que un
 * nombre o comentario raro no rompa la generación.
 */
const safe = (v: unknown): string => {
  const raw = v === null || v === undefined || v === '' ? '-' : String(v);
  return raw
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[\r\t]/g, ' ')
    .replace(/[^\n\x20-\x7E -ÿ]/g, '?');
};

const C = { ink: '#111827', navy: '#1f2a44', muted: '#4b5563', border: '#9ca3af', head: '#e5e7eb', label: '#f3f4f6' };
const F = { r: 'Times-Roman', b: 'Times-Bold', i: 'Times-Italic', bi: 'Times-BoldItalic' };

const MX = 50; // márgenes laterales
const TOP = 78; // deja espacio al encabezado de página
const BOTTOM = 64; // deja espacio al pie
const PAD = 4;

const ROMAN: Array<[number, string]> = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
const roman = (n: number): string => {
  let out = '';
  ROMAN.forEach(([v, s]) => { while (n >= v) { out += s; n -= v; } });
  return out;
};

class Writer {
  private sectionNo = 0;
  constructor(private readonly doc: PDFKit.PDFDocument) {}

  get width(): number { return this.doc.page.width - MX * 2; }
  private get limit(): number { return this.doc.page.height - BOTTOM; }

  ensure(h: number): void {
    if (this.doc.y + h > this.limit) this.doc.addPage();
  }

  private textH(text: string, w: number, font: string, size: number): number {
    this.doc.font(font).fontSize(size);
    return this.doc.heightOfString(text, { width: w });
  }

  /** Dibuja una celda con borde; devuelve nada. La altura la decide quien llama (fila). */
  private cell(x: number, y: number, w: number, h: number, text: string, o: { fill?: string; font?: string; size?: number; color?: string; align?: 'left' | 'right' | 'center' } = {}): void {
    const d = this.doc;
    if (o.fill) d.rect(x, y, w, h).fill(o.fill);
    d.rect(x, y, w, h).lineWidth(0.5).strokeColor(C.border).stroke();
    d.font(o.font ?? F.r).fontSize(o.size ?? 9.5).fillColor(o.color ?? C.ink)
      .text(text, x + PAD, y + PAD, { width: w - PAD * 2, align: o.align ?? 'left' });
  }

  private rowHeight(cells: Array<{ w: number; text: string; font?: string; size?: number }>): number {
    return Math.max(...cells.map((c) => this.textH(c.text, c.w - PAD * 2, c.font ?? F.r, c.size ?? 9.5) + PAD * 2));
  }

  /** Una fila de celdas; todas toman la altura de la más alta y la fila no se parte entre páginas. */
  private row(cells: Array<{ w: number; text: string; fill?: string; font?: string; size?: number; color?: string; align?: 'left' | 'right' | 'center' }>, minNext = 0): void {
    const heights = cells.map((c) => this.textH(c.text, c.w - PAD * 2, c.font ?? F.r, c.size ?? 9.5) + PAD * 2);
    const h = Math.max(...heights);
    this.ensure(h + minNext);
    const y = this.doc.y;
    let x = MX;
    cells.forEach((c) => { this.cell(x, y, c.w, h, c.text, c); x += c.w; });
    this.doc.y = y + h;
  }

  /** Portada: título centrado y cuadro de identificación del empleado. */
  cover(data: EmployeeFilePdfData): void {
    const d = this.doc;
    d.font(F.b).fontSize(22).fillColor(C.navy).text('EMPLOYEE FILE', MX, d.y, { width: this.width, align: 'center', characterSpacing: 3 });
    d.font(F.i).fontSize(11).fillColor(C.muted).text('Personnel Record', MX, d.y + 2, { width: this.width, align: 'center' });
    d.y += 8;
    d.moveTo(MX + 120, d.y).lineTo(MX + this.width - 120, d.y).lineWidth(0.8).strokeColor(C.navy).stroke();
    d.y += 14;

    const find = (label: string): string => {
      for (const s of data.profile) for (const [k, v] of s.fields) if (k === label) return String(v ?? '');
      return '';
    };
    const L = 100;
    const V = this.width / 2 - L;
    const pairs: Array<[string, string, string, string]> = [
      ['Full name', data.header.name, 'Employee No.', data.header.employeeNumber],
      ['Position / Role', find('Position / Role'), 'Status', data.header.status],
      ['Department', find('Department'), 'Hire date', find('Hire date')],
      ['Company', find('Company'), 'Location', find('Location')],
    ];
    pairs.forEach(([l1, v1, l2, v2]) =>
      this.row([
        { w: L, text: l1, fill: C.label, font: F.b, size: 9 },
        { w: V, text: safe(v1), font: F.r, size: 10 },
        { w: L, text: l2, fill: C.label, font: F.b, size: 9 },
        { w: V, text: safe(v2), font: F.r, size: 10 },
      ]));
    d.y += 6;
    d.font(F.i).fontSize(8.5).fillColor(C.muted).text(
      `Generated ${data.generatedAt.toISOString().replace('T', ' ').slice(0, 16)} UTC from Nova One. Read-only snapshot; Rates and payment data are not included.`,
      MX, d.y, { width: this.width, align: 'center' });
    d.y += 6;
  }

  section(title: string): void {
    this.ensure(60);
    const d = this.doc;
    d.y += 10;
    d.font(F.b).fontSize(11.5).fillColor(C.navy).text(`${roman(++this.sectionNo)}.  ${safe(title).toUpperCase()}`, MX, d.y, { width: this.width, characterSpacing: 0.6 });
    const y = d.y + 2;
    d.moveTo(MX, y).lineTo(MX + this.width, y).lineWidth(1.4).strokeColor(C.navy).stroke();
    d.moveTo(MX, y + 2.5).lineTo(MX + this.width, y + 2.5).lineWidth(0.4).strokeColor(C.navy).stroke();
    d.y = y + 9;
  }

  /** Datos de la ficha como formulario: etiqueta sombreada + valor, 2 pares por fila; los textos largos ocupan la fila. */
  form(fields: KV[]): void {
    const L = 92;
    const half = this.width / 2;
    let i = 0;
    while (i < fields.length) {
      const a = fields[i];
      const aLong = safe(a[1]).length > 48;
      const b = !aLong ? fields[i + 1] : undefined;
      const bLong = b ? safe(b[1]).length > 48 : false;
      if (b && !bLong) {
        this.row([
          { w: L, text: safe(a[0]), fill: C.label, font: F.b, size: 8.5 },
          { w: half - L, text: safe(a[1]) },
          { w: L, text: safe(b[0]), fill: C.label, font: F.b, size: 8.5 },
          { w: half - L, text: safe(b[1]) },
        ]);
        i += 2;
      } else {
        this.row([
          { w: L, text: safe(a[0]), fill: C.label, font: F.b, size: 8.5 },
          { w: this.width - L, text: safe(a[1]) },
        ]);
        i += 1;
      }
    }
  }

  /** Un registro del historial: fila de cabecera sombreada (fecha | descripción | monto y estado) y filas etiqueta/valor. */
  record(r: PdfRecord): void {
    const DATE = 62;
    const RIGHT = 118;
    const right = [r.amount, r.status ? String(r.status).toUpperCase() : ''].filter(Boolean).join('  ');
    const L = 112;
    const head = [
      { w: DATE, text: safe(r.date), fill: C.head, font: F.b, size: 9 },
      { w: this.width - DATE - RIGHT, text: safe(r.title), fill: C.head, font: F.b, size: 9.5 },
      { w: RIGHT, text: safe(right), fill: C.head, font: F.b, size: 8.5, align: 'right' as const },
    ];
    const body = r.lines.map(([k, v]) => [
      { w: L, text: safe(k), fill: C.label, font: F.bi, size: 8.5 },
      { w: this.width - L, text: safe(v), size: 9 },
    ]);
    // Un registro corto se mantiene en una sola página; uno largo puede continuar, pero la cabecera nunca queda huérfana.
    const total = this.rowHeight(head) + body.reduce((h, cells) => h + this.rowHeight(cells), 0);
    const usable = this.doc.page.height - BOTTOM - TOP;
    if (total <= usable && this.doc.y + total > this.limit) this.doc.addPage();
    this.row(head, 26);
    body.forEach((cells) => this.row(cells));
    this.doc.y += 8;
  }

  note(text: string): void {
    this.ensure(20);
    this.doc.font(F.i).fontSize(9.5).fillColor(C.muted).text(safe(text), MX, this.doc.y, { width: this.width });
    this.doc.y += 4;
  }
}

/** Encabezado y pie de cada página; se escriben al final, cuando ya se conoce el total de páginas. */
function decoratePages(doc: PDFKit.PDFDocument, data: EmployeeFilePdfData): void {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const { width, height } = doc.page;
    const m = doc.page.margins;
    const saved = { top: m.top, bottom: m.bottom };
    m.top = 0; m.bottom = 0; // evita que escribir en el margen dispare una página nueva
    const w = width - MX * 2;

    doc.font(F.b).fontSize(9).fillColor(C.navy).text('NOVA DRIVING SCHOOL', MX, 34, { width: w / 2, lineBreak: false, characterSpacing: 1.2 });
    doc.font(F.i).fontSize(9).fillColor(C.muted).text('Confidential - Personnel File', MX + w / 2, 34, { width: w / 2, align: 'right', lineBreak: false });
    doc.moveTo(MX, 50).lineTo(MX + w, 50).lineWidth(1.2).strokeColor(C.navy).stroke();
    doc.moveTo(MX, 53).lineTo(MX + w, 53).lineWidth(0.4).strokeColor(C.navy).stroke();

    const fy = height - 46;
    doc.moveTo(MX, fy).lineTo(MX + w, fy).lineWidth(0.4).strokeColor(C.border).stroke();
    doc.font(F.r).fontSize(8.5).fillColor(C.muted)
      .text(`${safe(data.header.name)}  (${safe(data.header.employeeNumber)})`, MX, fy + 6, { width: w / 2, lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, MX + w / 2, fy + 6, { width: w / 2, align: 'right', lineBreak: false });

    m.top = saved.top; m.bottom = saved.bottom;
  }
}

/** Genera el PDF del expediente completo en memoria. */
export function buildEmployeeFilePdf(data: EmployeeFilePdfData): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: TOP, bottom: BOTTOM, left: MX, right: MX },
      bufferPages: true,
      info: { Title: `Employee File - ${safe(data.header.name)}`, Author: 'Nova One', Subject: 'Employee File' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {
      const w = new Writer(doc);
      w.cover(data);

      data.profile.forEach((s: PdfSection) => {
        w.section(s.title);
        w.form(s.fields);
      });

      data.modules.forEach((m: PdfModule) => {
        w.section(`${m.title} (${m.records.length})`);
        if (m.error) w.note(m.error);
        else if (!m.records.length) w.note('No records on file.');
        else m.records.forEach((r) => w.record(r));
      });

      decoratePages(doc, data);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
