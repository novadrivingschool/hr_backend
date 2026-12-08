import { EMPLOYEE_DOCUMENTS, isOnFile } from './employee-file.documents';
import { BadRequestException, Injectable, Logger, NotFoundException, InternalServerErrorException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import axios from 'axios';
import archiver = require('archiver');
import { Employee } from '../employees/entities/employee.entity';
import { TimeOffRequest } from '../time_off_request/entities/time_off_request.entity';
import { Absence } from '../absence/entities/absence.entity';
import { DisciplinaryRecord } from '../disciplinary-record/entities/disciplinary-record.entity';
import { Review360 } from '../review-360/entities/review-360.entity';
import { buildEmployeeFilePdf } from './employee-file.pdf';
import { EmployeeFilePdfData, KV, PdfModule, PdfRecord, PdfSection } from './employee-file.types';

const NEGATIVE = /not approved|cancel|reject|denied/i;
const NEUTRAL = /^(pending|not processed|)$/i;

const day = (v: unknown): string => (v ? String(v).slice(0, 10) : '');
const money = (n: unknown): string => (n === null || n === undefined || n === '' ? '-' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const notes = (v: unknown): string => (Array.isArray(v) ? v.filter(Boolean).join(' | ') : String(v ?? '')) || '-';
const files = (a: unknown): string => (Array.isArray(a) && a.length ? `${a.length} file(s)` : 'None');
const label = (code: unknown): string =>
  String(code ?? '')
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
const person = (p: any): string => (p ? `${p.name ?? ''} ${p.last_name ?? ''}`.trim() || String(p.employee_number ?? '') : '');
const mask = (v: unknown): string => {
  const s = String(v ?? '').replace(/\s/g, '');
  return s ? `**** ${s.slice(-4)}` : '';
};

/** Estado global a partir de las etapas de aprobación: negativo gana; si no, la última etapa con estado real. */
function overallStatus(stages: any[]): string {
  const list = stages.map((s) => String(s?.status ?? '').trim());
  const neg = list.find((s) => NEGATIVE.test(s));
  if (neg) return neg;
  for (let i = list.length - 1; i >= 0; i--) if (!NEUTRAL.test(list[i])) return list[i];
  return 'Pending';
}

const stageLine = (name: string, s: any): KV => {
  if (!s || (!s.status && !s.by)) return [name, '-'];
  return [name, [s.status || '-', s.by ? `by ${s.by}` : '', [s.date, s.time].filter(Boolean).join(' ')].filter(Boolean).join(' - ')];
};

@Injectable()
export class EmployeeFileService {
  private readonly logger = new Logger(EmployeeFileService.name);

  constructor(
    @InjectRepository(Employee) private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(TimeOffRequest) private readonly torRepo: Repository<TimeOffRequest>,
    @InjectRepository(Absence) private readonly absenceRepo: Repository<Absence>,
    @InjectRepository(DisciplinaryRecord) private readonly disciplinaryRepo: Repository<DisciplinaryRecord>,
    @InjectRepository(Review360) private readonly review360Repo: Repository<Review360>,
  ) {}

  async buildPdf(employeeNumber: string, applicableDocs?: string[]): Promise<{ buffer: Buffer; filename: string }> {
    const employee = await this.employeeRepo.findOne({ where: { employee_number: employeeNumber } });
    if (!employee) throw new NotFoundException(`Employee ${employeeNumber} not found.`);

    // Cada módulo falla por separado: un servicio caído no tumba el PDF, pero queda indicado en la sección.
    const modules = await Promise.all([
      this.runModule('Time Off Requests', () => this.timeOff(employeeNumber)),
      this.runModule('Extra Hours', () => this.extraHours(employeeNumber)),
      this.runModule('Reimbursements', () => this.reimbursements(employeeNumber)),
      this.runModule('Advanced Requests', () => this.advancedRequests(employeeNumber)),
      this.runModule('Absences', () => this.absences(employeeNumber)),
      this.runModule('Disciplinary Processes', () => this.disciplinary(employeeNumber)),
      this.runModule('360 Reviews', () => this.reviews360(employeeNumber)),
    ]);

    const now = new Date();
    const data: EmployeeFilePdfData = {
      generatedAt: now,
      header: {
        name: `${employee.name ?? ''} ${employee.last_name ?? ''}`.trim(),
        employeeNumber: employee.employee_number,
        status: employee.status ?? '',
        subtitle: [(employee.multi_position ?? []).join(', '), (employee.multi_department ?? []).join(', ')].filter(Boolean).join(' | '),
      },
      profile: [...this.profile(employee), ...this.documents(employee, applicableDocs)],
      modules,
    };

    let buffer: Buffer;
    try {
      buffer = await buildEmployeeFilePdf(data);
    } catch (err: any) {
      this.logger.error(`[buildPdf] employee=${employeeNumber} render failed: ${err?.message}`, err?.stack);
      throw new InternalServerErrorException('Could not generate the PDF.');
    }
    return { buffer, filename: `Employee_File_${employeeNumber}_${now.toISOString().slice(0, 10)}.pdf` };
  }

  private async runModule(title: string, load: () => Promise<PdfRecord[]>): Promise<PdfModule> {
    try {
      return { title, records: (await load()).sort((a, b) => String(b.date).localeCompare(String(a.date))) };
    } catch (err: any) {
      this.logger.warn(`[module ${title}] ${err?.message}`);
      return { title, records: [], error: 'This section could not be retrieved when the PDF was generated.' };
    }
  }

  // ── Ficha: igual que la pantalla; SIN Rates ni datos de pago; cuenta bancaria enmascarada ──────────
  /** Estado de archivo de documentos y políticas (solo si está cargado o no; no se incluyen los archivos). */
  private documents(e: Employee, applicable?: string[]): PdfSection[] {
    const flags = e as unknown as Record<string, unknown>;
    const groups = new Map<string, KV[]>();
    for (const d of EMPLOYEE_DOCUMENTS) {
      if (applicable && !applicable.includes(d.file)) continue;
      const on = isOnFile(flags[`${d.file.replace(/\.[^.]+$/, '')}url`]);
      const list = groups.get(d.group) ?? [];
      list.push([d.label, on ? 'On file' : 'Not on file']);
      groups.set(d.group, list);
    }
    return [...groups.entries()].map(([title, fields]) => ({ title, fields }));
  }

  private profile(e: Employee): PdfSection[] {
    const x: any = e;
    return [
      {
        title: 'Job Information',
        fields: [
          ['Employee number', x.employee_number], ['Status', x.status], ['Hire date', day(x.hire_date)],
          ['Company', (x.multi_company ?? []).join(', ')], ['Type of job', (x.multi_type_of_job ?? []).join(', ')],
          ['Worker category', x.worker_category], ['Position / Role', (x.multi_position ?? []).join(', ')],
          ['Department', (x.multi_department ?? []).join(', ')], ['Location', (x.multi_location ?? []).join(', ')],
          ['Work schedule', x.work_schedule], ['Type of schedule', x.type_of_schedule],
          ['Nova email', x.nova_email], ['Nickname', x.nickname],
          ['Assigned vehicle', x.assigned_vehicle || x.vehicle_name], ['Job change reason', x.job_change_reason],
          ['Activity details', x.activity_details], ['Observations', x.observations],
        ],
      },
      {
        title: 'Personal Information',
        fields: [
          ['Personal email', x.personal_email], ['Phone', [x.country_code, x.personal_phone].filter(Boolean).join(' ')],
          ['Birthdate', day(x.birthdate)], ['Gender', x.gender], ['Marital status', x.marital_status], ['Since', day(x.since)],
          ['Ethnicity', x.ethnicity], ['Race', x.race], ['ID type', x.id_type], ['ID number', x.id_number],
          ['Driver license', x.driver_license], ['Driver license expiration', day(x.driver_license_expiration)],
          ['Country', x.country], ['State', x.state], ['City', x.city], ['Address', x.address], ['Postal code', x.postal_code],
          ['Medicare', x.medicare], ['Medicaid', x.medicaid], ['Tobacco user', x.tabacco_user], ['Veteran', x.veteran],
        ],
      },
      {
        title: 'Emergency Contact',
        fields: [
          ['Name', [x.name_emergency, x.last_name_emergency].filter(Boolean).join(' ')], ['Relationship', x.relationship_emergency],
          ['Phone', x.phone_emergency], ['Address', x.address_emergency],
        ],
      },
      {
        title: 'Wire Transfer Information',
        fields: [
          ['Payment method', x.wire_payment_method], ['Bank', x.wire_bank], ['Bank location', x.wire_location_city_country],
          ['Routing / SWIFT', x.wire_routing_swift], ['Type of account', x.wire_type_of_account],
          ['Account number', mask(x.wire_account_number)], ['Street address', x.wire_street_address],
          ['Address line 2', x.wire_address_line2], ['City', x.wire_city], ['State / Region', x.wire_state_region],
          ['Postal / ZIP', x.wire_postal_zip_code], ['Country', x.wire_country],
        ],
      },
    ];
  }

  // ── hr_backend (misma base de datos) ────────────────────────────────────────────────────────────────
  private async timeOff(n: string): Promise<PdfRecord[]> {
    const rows = await this.torRepo
      .createQueryBuilder('r')
      .where(`r.employee_data::jsonb ->> 'employee_number' = :n`, { n })
      .orderBy('r.createdDate', 'DESC')
      .addOrderBy('r.createdTime', 'DESC')
      .getMany();
    return rows.map((r: any) => {
      const range = r.startDate && r.endDate ? `${day(r.startDate)} to ${day(r.endDate)}` : `${day(r.hourDate)} ${r.startTime ?? ''}-${r.endTime ?? ''}`.trim();
      const ci = r.cancellation_info;
      const cancelled = !!ci?.cancelled_by;
      const approval = (a: any) => (a ? `${a.approved ? 'Approved' : 'Not approved / pending'}${a.by ? ` - ${a.by}` : ''} ${a.date ?? ''}`.trim() : '-');
      return {
        date: day(r.createdDate),
        title: `${r.requestType || 'Time off'}${r.otherDescription ? ` (${r.otherDescription})` : ''} - ${range}`,
        status: cancelled ? 'Cancelled' : r.status,
        lines: [
          ['Time type', r.timeType], ['Comments', r.comments || '-'],
          ['Coordinator', approval(r.coordinator_approval)], ['Coordinator comments', r.coordinator_comments || '-'],
          ['HR', approval(r.hr_approval)], ['HR comments', r.hr_comments || '-'],
          ...(cancelled ? ([['Cancelled', `${ci.cancelled_by} (${ci.role ?? '-'}) ${ci.date ?? ''}${ci.reason ? ` - ${ci.reason}` : ''}`], ['Paid', ci.is_paid ? 'Yes' : 'No'], ['Recovery required', ci.recovery_required ? 'Yes' : 'No']] as KV[]) : []),
        ],
      };
    });
  }

  private async absences(n: string): Promise<PdfRecord[]> {
    const rows = await this.absenceRepo
      .createQueryBuilder('a')
      .where(`a.employee_data::jsonb ->> 'employee_number' = :n`, { n })
      .orderBy('a.createdDate', 'DESC')
      .addOrderBy('a.createdTime', 'DESC')
      .getMany();
    return rows.map((r: any) => {
      const range = r.startDate && r.endDate ? `${day(r.startDate)} to ${day(r.endDate)}` : `${day(r.hourDate)} ${r.startTime ?? ''}-${r.endTime ?? ''}`.trim();
      const ci = r.cancellation_info;
      return {
        date: day(r.createdDate),
        title: `${r.requestType || 'Absence'} - ${range}`,
        status: r.status,
        lines: [
          ['Time type', r.timeType], ['Comments', r.comments || '-'],
          ...(ci?.cancelled_by ? ([['Cancelled', `${ci.cancelled_by} (${ci.role ?? '-'}) ${ci.date ?? ''}${ci.reason ? ` - ${ci.reason}` : ''}`], ['Paid', ci.is_paid ? 'Yes' : 'No'], ['Recovery required', ci.recovery_required ? 'Yes' : 'No']] as KV[]) : []),
        ],
      };
    });
  }

  private async disciplinary(n: string): Promise<PdfRecord[]> {
    const rows = await this.disciplinaryRepo
      .createQueryBuilder('rec')
      .where('rec.deletedAt IS NULL')
      .andWhere(`rec.employee ->> 'employee_number' = :n`, { n })
      .orderBy('rec.meeting_date', 'DESC')
      .getMany();
    return rows.map((r: any) => ({
      date: day(r.meeting_date),
      title: `${label(r.document_type)} - ${label(r.category)}`,
      status: label(r.acknowledgement_status),
      lines: [
        ['Incident date', day(r.incident_date) || '-'], ['Description', r.description || '-'], ['Action plan', r.action_plan || '-'],
        ['Follow-up', r.follow_up_required ? `${day(r.follow_up_date)} - ${label(r.follow_up_status)}` : 'Not required'],
        ['Notes', r.notes || '-'], ['Attachments', files(r.attachments)], ['Created by', person(r.created_by) || '-'],
      ],
    }));
  }

  /** 360: solo periodo, archivos y autor. La tarifa nueva, su fecha y las notas libres quedan fuera (Rates excluido). */
  /**
   * ZIP con los documentos (solo grupo "Documents", no políticas) cargados del empleado. Los archivos viven en S3
   * (Employees/<n>/<file>): se pide la URL temporal a Nova One (/s3/publicurl, la misma que usa el frontend) y se descarga.
   * `files` se filtra contra el catálogo y contra las banderas del empleado: no se puede pedir una ruta arbitraria.
   */
  async buildDocumentsZip(employeeNumber: string, files: string[]): Promise<{ buffer: Buffer; filename: string }> {
    const employee = await this.employeeRepo.findOne({ where: { employee_number: employeeNumber } });
    if (!employee) throw new NotFoundException(`Employee ${employeeNumber} not found.`);
    const novaOne = (process.env.NOVA_ONE_API ?? '').trim().replace(/\/+$/, '');
    if (!novaOne) throw new InternalServerErrorException('NOVA_ONE_API is not configured.');

    const flags = employee as unknown as Record<string, unknown>;
    const wanted = EMPLOYEE_DOCUMENTS.filter(
      (d) => d.group === 'Documents' && files.includes(d.file) && isOnFile(flags[`${d.file.replace(/\.[^.]+$/, '')}url`]),
    );
    if (!wanted.length) throw new NotFoundException('This employee has no documents on file.');

    const why = (err: any) =>
      `${err?.message ?? 'error'}${err?.response?.status ? ` (HTTP ${err.response.status})` : ''}${err?.config?.url ? ` at ${String(err.config.url).split('?')[0]}` : ''}`;

    // Una sola llamada a Nova One para todos los enlaces (/s3/publicurls devuelve las URLs en el mismo orden).
    let urls: (string | null)[];
    try {
      const link = await axios.post(`${novaOne}/s3/publicurls`, { folder_name: `Employees/${employeeNumber}`, file_names: wanted.map((d) => d.file) }, { timeout: 30000 });
      urls = Array.isArray(link.data?.urls) ? link.data.urls : [];
    } catch (err: any) {
      this.logger.error(`[zip] employee=${employeeNumber} could not get S3 links: ${why(err)}`);
      throw new InternalServerErrorException(`Could not reach Nova One to get the document links: ${why(err)}`);
    }

    // Descargas de S3 con concurrencia limitada para no saturar la red.
    const results: { d: (typeof wanted)[number]; data: Buffer | null; reason: string }[] = [];
    let next = 0;
    const worker = async () => {
      while (next < wanted.length) {
        const i = next++;
        const d = wanted[i];
        try {
          const url = urls[i];
          if (!url) throw new Error('Nova One returned no link for this file');
          const file = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000, maxContentLength: 50 * 1024 * 1024 });
          results[i] = { d, data: Buffer.from(file.data), reason: '' };
        } catch (err: any) {
          const reason = why(err);
          this.logger.warn(`[zip] employee=${employeeNumber} file=${d.file} failed: ${reason}`);
          results[i] = { d, data: null, reason };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, wanted.length) }, worker));

    const ok = results.filter((r) => r.data);
    if (!ok.length) throw new InternalServerErrorException(`Could not download the documents: ${results[0]?.reason ?? 'unknown error'}`);

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const zip = archiver('zip', { zlib: { level: 6 } });
      const chunks: Buffer[] = [];
      zip.on('data', (c: Buffer) => chunks.push(c));
      zip.on('error', reject);
      zip.on('end', () => resolve(Buffer.concat(chunks)));
      for (const r of ok) zip.append(r.data as Buffer, { name: `${r.d.label}${r.d.file.slice(r.d.file.lastIndexOf('.'))}` });
      const failed = results.filter((r) => !r.data).map((r) => r.d.label);
      if (failed.length) zip.append(`These documents could not be downloaded:\n${failed.join('\n')}\n`, { name: '_not_downloaded.txt' });
      void zip.finalize();
    });

    const person = [employee.name, employee.last_name].filter(Boolean).join(' ').trim() || employeeNumber;
    const clean = person.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim() || employeeNumber;
    return { buffer, filename: `${clean}.zip` };
  }

  private async reviews360(n: string): Promise<PdfRecord[]> {
    const rows = await this.review360Repo
      .createQueryBuilder('review')
      .where('review.deletedAt IS NULL')
      .andWhere(`review.employee ->> 'employee_number' = :n`, { n })
      .orderBy('review.period_end', 'DESC')
      .getMany();
    return rows.map((r: any) => ({
      date: day(r.period_end),
      title: `Evaluated period ${day(r.period_start)} to ${day(r.period_end)}`,
      lines: [['Attachments', files(r.attachments)], ['Created by', person(r.created_by) || '-']],
    }));
  }

  // ── accounting_backend (otro servicio): mismos endpoints por empleado que usa la pantalla ───────────
  private async accounting(path: string): Promise<any[]> {
    const base = (process.env.ACCOUNTING_API ?? '').trim().replace(/\/+$/, '');
    if (!base) throw new BadRequestException('ACCOUNTING_API is not configured.');
    const res = await axios.get(`${base}/${path}`, { timeout: 15000 });
    return Array.isArray(res.data) ? res.data : Array.isArray(res.data?.data) ? res.data.data : [];
  }

  private async extraHours(n: string): Promise<PdfRecord[]> {
    const rows = await this.accounting(`extra-hours/employee/${encodeURIComponent(n)}`);
    return rows.map((r) => ({
      date: day(r.date),
      title: `${r.start_time ?? ''}-${r.end_time ?? ''} (${r.total_time ?? '-'})`,
      status: overallStatus([r.coordinator, r.management, r.accounting]),
      lines: [
        stageLine('Coordinator', r.coordinator), stageLine('Management', r.management), stageLine('Accounting', r.accounting),
        ['Employee notes', notes(r.employee_notes)], ['Coordinator notes', notes(r.coordinator_notes)],
        ['Management notes', notes(r.management_notes)], ['Accounting notes', notes(r.accounting_notes)],
        ['Attachments', files(r.attachments)],
      ],
    }));
  }

  private moneyRecords(rows: any[]): PdfRecord[] {
    return rows.map((r) => ({
      date: day(r.date),
      title: r.payment_type || '-',
      amount: money(r.amount),
      status: overallStatus([r.manager_approval, r.queued_status, r.processed_status]),
      lines: [
        stageLine('Manager', r.manager_approval), stageLine('Queued', r.queued_status), stageLine('Processed', r.processed_status),
        ['Employee notes', notes(r.employee_notes)], ['Accounting notes', notes(r.accounting_notes)], ['Attachments', files(r.attachments)],
      ],
    }));
  }

  private async reimbursements(n: string): Promise<PdfRecord[]> {
    return this.moneyRecords(await this.accounting(`reimbursements/employee/${encodeURIComponent(n)}`));
  }

  private async advancedRequests(n: string): Promise<PdfRecord[]> {
    return this.moneyRecords(await this.accounting(`advanced-request/employee/${encodeURIComponent(n)}`));
  }
}
