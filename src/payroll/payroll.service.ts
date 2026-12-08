import { Injectable, InternalServerErrorException, BadRequestException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, IsNull, Repository } from 'typeorm';
import { Employee } from '../employees/entities/employee.entity';
import { ScheduleEvent } from 'src/schedule_event/entities/schedule_event.entity';
import { Timesheet } from './entities/timesheet.entity';
import { Holiday } from 'src/holidays/entities/holiday.entity';
import { WorkSchedule } from 'src/employees/entities/work-schedule.enum';
import { RegisterEnum } from 'src/schedule_event/entities/register.enum';
import * as puppeteer from 'puppeteer';
import { buildSingleEmployeeHtml } from './templates/payroll-report.template';
import { buildSummaryEmployeeHtml } from './templates/payroll-summary-report.template';
import axios from 'axios';
import * as jwt from 'jsonwebtoken';
import * as fs from 'fs';
import * as path from 'path';
import * as ExcelJS from 'exceljs';
import { EmployeeSchedule } from 'src/employee_schedule/entities/employee_schedule.entity';
import { FixedSchedule } from 'src/fixed_schedule/entities/fixed_schedule.entity';
import { PDFDocument } from 'pdf-lib';
import archiver from 'archiver';
import { PassThrough } from 'stream';
import * as JSZip from 'jszip';
import { TimesheetRecord } from 'src/timesheet-records/entities/timesheet-record.entity';
import { EmployeeRateHistory } from 'src/employees/entities/employee-rate-history.entity';

type EmployeePdfItem = {
  employee_number: string;
  name: string;
  last_name: string;
  buffer: Buffer;
};

type AttendanceSource = 'time_clock_wizard' | 'activity_report' | null;

type AttendanceSourceOutput =
  | 'time_clock_wizard'
  | 'activity_report'
  | 'none'
  | 'holiday_schedule'
  | 'holiday_default_8h';

type PayableHoursSource =
  | 'master_schedule'
  | 'time_clock_wizard'
  | 'activity_report'
  | 'no_attendance_data'
  | 'holiday_schedule'
  | 'holiday_default_8h';

// Un día de un empleado en el reporte NOVA/V-O (hoja "Detalle por día"): las
// horas del TCW junto a las horas de Activity de ese mismo día.
type NovaVoutDay = {
  employee: string;
  date: string;
  // TCW: suma de todos los turnos del día.
  hours: number;
  // 'Activity ONE' | 'Activity VOUT' | null (ninguno de los dos trae datos).
  source: string | null;
  // Suma de los pares entrada/salida completos de Activity. null = no hay
  // ningún par completo ("sin dato"), que NO es lo mismo que 0 horas.
  activityHours: number | null;
  hasActivityEvents: boolean;
  // Algún turno del TCW sin su entrada o su salida de Activity (igual que la
  // tabla: los eventos de Activity se asignan por turno, no por día).
  activityIncomplete: boolean;
  // Algún turno fuera de tolerancia contra TCW (lo decide
  // buildClockComparisonDetailRows, igual que el ERROR de la tabla). Es por
  // turno: el total del día puede cuadrar igual (p.ej. almuerzo marcado a
  // distinta hora en cada sistema).
  diffExceeded: boolean;
};

@Injectable()
export class PayrollService {
  constructor(
    @InjectRepository(Employee)
    private readonly employeeRepository: Repository<Employee>,
    @InjectRepository(ScheduleEvent)
    private readonly scheduleEventRepository: Repository<ScheduleEvent>,
    @InjectRepository(Timesheet)
    private readonly timesheetRepository: Repository<Timesheet>,
    @InjectRepository(Holiday)
    private readonly holidayRepository: Repository<Holiday>,
    @InjectRepository(EmployeeSchedule)
    private readonly scheduleRepo: Repository<EmployeeSchedule>,
    @InjectRepository(TimesheetRecord)
    private readonly timesheetRecordRepository: Repository<TimesheetRecord>,
    @InjectRepository(EmployeeRateHistory)
    private readonly rateHistoryRepository: Repository<EmployeeRateHistory>,
  ) { }

  private formatPayrollRangeText(
    rangeStart: string | null | undefined,
    rangeEnd: string | null | undefined,
  ): string | null {
    const start = rangeStart ? String(rangeStart) : null;
    const end = rangeEnd ? String(rangeEnd) : null;

    if (start && end) return `${start} - ${end}`;
    return start || end || null;
  }

  private safeFileName(value: string): string {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9-_]+/g, '_')
      .replace(/^_+|_+$/g, '');
  }

  private async renderEmployeePdf(
    page: puppeteer.Page,
    emp: any,
    work_schedule: WorkSchedule,
    start_date: string,
    end_date: string,
  ): Promise<Buffer> {
    const html = buildSingleEmployeeHtml(emp, work_schedule, start_date, end_date);

    await page.setContent(html, {
      waitUntil: 'load',
      timeout: 0,
    });

    const contentHeight = await page.evaluate(() => {
      const container = document.getElementById('report-container');
      return container ? container.offsetHeight : document.body.scrollHeight;
    });

    const finalHeight = Math.max(contentHeight + 36, 900);

    const pdfBuffer = await page.pdf({
      width: '800px',
      height: `${finalHeight}px`,
      printBackground: true,
      margin: {
        top: '0',
        right: '0',
        bottom: '0',
        left: '0',
      },
      timeout: 0,
    });

    return Buffer.from(pdfBuffer);
  }

  private async renderEmployeePdfBuffer(
    page: puppeteer.Page,
    emp: any,
    work_schedule: WorkSchedule,
    start_date: string,
    end_date: string,
  ): Promise<Buffer> {
    const html = buildSingleEmployeeHtml(emp, work_schedule, start_date, end_date);

    await page.setContent(html, {
      waitUntil: 'load',
      timeout: 0,
    });

    await page.emulateMediaType('screen');

    const pdfBuffer = await page.pdf({
      format: 'Letter',
      printBackground: true,
      preferCSSPageSize: true,
      margin: {
        top: '0',
        right: '0',
        bottom: '0',
        left: '0',
      },
      timeout: 0,
    });

    return Buffer.from(pdfBuffer);
  }

  private async generatePayrollEmployeePdfs(
    work_schedule: WorkSchedule,
    start_date: string,
    end_date: string,
  ): Promise<EmployeePdfItem[]> {
    const data = await this.getPayrollData(work_schedule, start_date, end_date);

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(0);
      page.setDefaultTimeout(0);

      const result: EmployeePdfItem[] = [];

      for (const emp of data) {
        const buffer = await this.renderEmployeePdf(
          page,
          emp,
          work_schedule,
          start_date,
          end_date,
        );

        result.push({
          employee_number: emp.employee_number,
          name: emp.name,
          last_name: emp.last_name,
          buffer,
        });
      }

      return result;
    } finally {
      await browser.close();
    }
  }

  private resolvePayableHoursSource(params: {
    isHoliday: boolean;
    holidayMode?: 'schedule' | 'default_8h' | null;
    attendanceSource: AttendanceSource;
    authorizedHours: number;
    payableHours: number;
  }): PayableHoursSource {
    const authorizedHours = this.roundPayroll(params.authorizedHours ?? 0);
    const payableHours = this.roundPayroll(params.payableHours ?? 0);

    if (params.isHoliday) {
      if (params.holidayMode === 'schedule') return 'holiday_schedule';
      if (params.holidayMode === 'default_8h') return 'holiday_default_8h';
    }

    if (!params.attendanceSource && payableHours <= 0) {
      return 'no_attendance_data';
    }

    if (payableHours >= authorizedHours && authorizedHours > 0) {
      return 'master_schedule';
    }

    if (params.attendanceSource === 'time_clock_wizard') {
      return 'time_clock_wizard';
    }

    if (params.attendanceSource === 'activity_report') {
      return 'activity_report';
    }

    return 'master_schedule';
  }

  private buildHolidayFallbackScheduleDetails(params: {
    holidays: Array<{
      id: string;
      name: string;
      date: string;
      authorized_hours?: number | null;
    }>;
    existingScheduleDetails: Array<{
      date: string;
      [key: string]: any;
    }>;
    baseScheduleDetailsForRate: Array<{
      date: string;
      total_hours: number;
      [key: string]: any;
    }>;
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>;
  }) {
    const existingDates = new Set(
      (params.existingScheduleDetails || []).map((day) => day.date),
    );

    // Red de seguridad: solo aplica a holidays creados antes de que este
    // campo existiera (authorized_hours = NULL en DB). Desde el frontend el
    // campo es obligatorio, así que en la práctica esto no debería usarse.
    const legacyDefaultHolidayHours = 8;

    return (params.holidays || [])
      .filter((holiday) => holiday?.date && !existingDates.has(holiday.date))
      .map((holiday) => {
        const rateInfo = this.resolveEffectiveRateByDate(
          holiday.date,
          params.rates,
          params.baseScheduleDetailsForRate,
        );

        const periodRate = this.roundPayroll(rateInfo?.period_rate ?? 0);
        const internalRatePerHour = Number(rateInfo?.internal_rate_per_hour ?? 0);
        const ratePerHour = this.roundPayroll(rateInfo?.rate_per_hour ?? 0);
        const payableHours =
          holiday.authorized_hours != null
            ? Number(holiday.authorized_hours)
            : legacyDefaultHolidayHours;
        const dayPayableAmount = this.roundPayroll(
          payableHours * internalRatePerHour,
        );

        return {
          date: holiday.date,
          is_holiday: true,
          holiday_id: holiday.id,
          holiday_name: holiday.name,
          holiday_names: [holiday.name],
          payroll_day: {
            rate_id: rateInfo?.rate_id ?? null,
            type: rateInfo?.type ?? null,
            type_of_rate: rateInfo?.type_of_rate ?? null,
            period_rate: periodRate,
            internal_rate_per_hour: internalRatePerHour,
            rate_per_hour: ratePerHour,
            authorized_hours: payableHours,
            authorized_lunch_hours: 0,
            real_worked_hours: 0,
            real_lunch_hours: 0,
            attendance_source: 'holiday_default_8h',
            payable_hours_source: 'holiday_default_8h',
            payable_hours: payableHours,
            day_payable_amount: dayPayableAmount,
          },
          master_schedule: {
            source: null,
            strict: null,
            shift_start: null,
            shift_end: null,
            lunch_start: null,
            lunch_end: null,
            lunch_total_hours: 0,
            scheduled_hours: payableHours,
            worked_hours: payableHours,
          },
          activity_report: null,
          time_clock_wizard: null,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  private roundPayroll(value: number | null | undefined): number {
    return Number(Number(value ?? 0).toFixed(2));
  }

  private timeToMinutes(value: string | null | undefined): number | null {
    if (!value) return null;

    const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return null;

    const hours = Number(match[1]);
    const minutes = Number(match[2]);

    if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;

    return (hours * 60) + minutes;
  }

  private resolvePreferredPayrollSource(
    tcwDay: any,
    activityDay: any,
  ): {
    provider: AttendanceSource;
    day: any | null;
  } {
    const hasTcw = Boolean(
      tcwDay &&
      (Number(tcwDay?.worked_hours ?? 0) > 0 ||
        (tcwDay?.shift_start && tcwDay?.shift_end)),
    );

    const hasActivity = Boolean(
      activityDay &&
      (Number(activityDay?.worked_hours ?? 0) > 0 ||
        (activityDay?.shift_start && activityDay?.shift_end)),
    );

    if (hasTcw) {
      return {
        provider: 'time_clock_wizard',
        day: tcwDay,
      };
    }

    if (hasActivity) {
      return {
        provider: 'activity_report',
        day: activityDay,
      };
    }

    return {
      provider: null,
      day: null,
    };
  }

  /**
   * Horas de lunch a descontar de UN turno, respetando su flag includes_lunch.
   *
   * Misma regla que EmployeeScheduleService.calculateLunchDeduction:
   *   includes_lunch = false → 0, aunque exista un Lunch registrado.
   *   includes_lunch = true  → el Lunch registrado que caiga dentro del turno,
   *                            con su duración real. Sin Lunch, 0.
   *
   * Todas las horas vienen ya normalizadas a 'HH:mm' de Chicago.
   */
  private lunchHoursForShift(
    shiftStart: string | null | undefined,
    shiftEnd: string | null | undefined,
    includesLunch: boolean,
    lunchStart: string | null | undefined,
    lunchEnd: string | null | undefined,
  ): number {
    if (!includesLunch) return 0;

    return this.overlapMinutes(shiftStart, shiftEnd, lunchStart, lunchEnd) / 60;
  }

  private overlapMinutes(
    startA: string | null | undefined,
    endA: string | null | undefined,
    startB: string | null | undefined,
    endB: string | null | undefined,
  ): number {
    const aStart = this.timeToMinutes(startA);
    const aEnd = this.timeToMinutes(endA);
    const bStart = this.timeToMinutes(startB);
    const bEnd = this.timeToMinutes(endB);

    if (
      aStart === null ||
      aEnd === null ||
      bStart === null ||
      bEnd === null ||
      aEnd <= aStart ||
      bEnd <= bStart
    ) {
      return 0;
    }

    const start = Math.max(aStart, bStart);
    const end = Math.min(aEnd, bEnd);

    return Math.max(0, end - start);
  }

  private calculatePayableHoursByScheduleRule(params: {
    strict?: boolean | null;
    authorized_hours: number | null | undefined;
    authorized_lunch_hours: number | null | undefined;
    master_shift_start?: string | null;
    master_shift_end?: string | null;
    real_shift_start?: string | null;
    real_shift_end?: string | null;
    real_worked_hours?: number | null | undefined;
    real_lunch_hours?: number | null | undefined;
  }) {
    const authorizedHours = this.roundPayroll(params.authorized_hours ?? 0);
    const authorizedLunchHours = this.roundPayroll(params.authorized_lunch_hours ?? 0);
    const realWorkedHours = this.roundPayroll(params.real_worked_hours ?? 0);
    const realLunchHours = this.roundPayroll(params.real_lunch_hours ?? 0);
    const strict = Boolean(params.strict);

    if (authorizedHours <= 0) {
      return {
        payable_hours: 0,
        late_in_hours: 0,
        early_out_hours: 0,
        extra_lunch_hours: 0,
      };
    }

    if (!strict) {
      return {
        payable_hours: this.roundPayroll(
          Math.min(authorizedHours, realWorkedHours > 0 ? realWorkedHours : 0),
        ),
        late_in_hours: 0,
        early_out_hours: 0,
        extra_lunch_hours: this.roundPayroll(
          Math.max(0, realLunchHours - authorizedLunchHours),
        ),
      };
    }

    const masterStart = this.timeToMinutes(params.master_shift_start);
    const masterEnd = this.timeToMinutes(params.master_shift_end);
    const realStart = this.timeToMinutes(params.real_shift_start);
    const realEnd = this.timeToMinutes(params.real_shift_end);

    const canUseStrictWindow =
      masterStart !== null &&
      masterEnd !== null &&
      realStart !== null &&
      realEnd !== null &&
      masterEnd > masterStart &&
      realEnd > realStart;

    if (!canUseStrictWindow) {
      return {
        payable_hours: this.roundPayroll(
          Math.min(authorizedHours, realWorkedHours > 0 ? realWorkedHours : 0),
        ),
        late_in_hours: 0,
        early_out_hours: 0,
        extra_lunch_hours: this.roundPayroll(
          Math.max(0, realLunchHours - authorizedLunchHours),
        ),
      };
    }

    const lateInMinutes = Math.max(0, realStart - masterStart);
    const earlyOutMinutes = Math.max(0, masterEnd - realEnd);
    const extraLunchHours = Math.max(0, realLunchHours - authorizedLunchHours);

    const payableHours = Math.max(
      0,
      authorizedHours -
      (lateInMinutes / 60) -
      (earlyOutMinutes / 60) -
      extraLunchHours,
    );

    return {
      payable_hours: this.roundPayroll(Math.min(authorizedHours, payableHours)),
      late_in_hours: this.roundPayroll(lateInMinutes / 60),
      early_out_hours: this.roundPayroll(earlyOutMinutes / 60),
      extra_lunch_hours: this.roundPayroll(extraLunchHours),
    };
  }

  private calculateHours(
    start: string | null | undefined,
    end: string | null | undefined,
  ): number {
    if (!start || !end) return 0;

    const startTime = new Date(start).getTime();
    const endTime = new Date(end).getTime();

    if (Number.isNaN(startTime) || Number.isNaN(endTime) || endTime <= startTime) {
      return 0;
    }

    return (endTime - startTime) / (1000 * 60 * 60);
  }

  private parseCsvDate(raw: string): string | null {
    try {
      const d = new Date(raw.trim());
      if (isNaN(d.getTime())) return null;
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    } catch {
      return null;
    }
  }

  // ── Holidays ─────────────────────────────────────────────────────────────
  private async fetchHolidaysInRange(
    start_date: string,
    end_date: string,
  ): Promise<Holiday[]> {
    return this.holidayRepository
      .createQueryBuilder('h')
      .where('h.is_active = true')
      .andWhere('h.date >= :start_date', { start_date })
      .andWhere('h.date <= :end_date', { end_date })
      .orderBy('h.date', 'ASC')
      .getMany();
  }

  private async fetchCompensations(
    employee_numbers: string[],
    start_date: string,
    end_date: string,
  ): Promise<Record<string, { in_favor: any[]; to_deduct: any[] }>> {
    try {
      const baseUrl = process.env.ACCOUNTING_API;
      const { data } = await axios.post<{ by_employee: any[] }>(
        `${baseUrl}/employee-compensation/payroll-summary`,
        { from: start_date, to: end_date, employee_numbers },
        { timeout: 10_000 },
      );

      const map: Record<string, { in_favor: any[]; to_deduct: any[] }> = {};
      for (const entry of data.by_employee ?? []) {
        map[entry.employee_number] = {
          in_favor: entry.in_favor ?? [],
          to_deduct: entry.to_deduct ?? [],
        };
      }
      return map;
    } catch (error) {
      console.error('⚠️  fetchCompensations falló:', error.message);
      return {};
    }
  }

  private sumCommissions(
    items: Array<{
      commission?: number;
    }>,
  ) {
    return Number(
      (items || [])
        .reduce((sum, item) => sum + Number(item.commission ?? 0), 0)
        .toFixed(2),
    );
  }

  private async fetchCommissions(
    employee_numbers: string[],
    start_date: string,
    end_date: string,
  ): Promise<Record<string, any[]>> {
    try {
      const baseUrl = process.env.ACCOUNTING_API;

      const { data } = await axios.post<{
        by_employee: Record<string, any[]>;
      }>(
        `${baseUrl}/commissions/by-employee-range`,
        {
          from: start_date,
          to: end_date,
          employee_numbers,
        },
        { timeout: 10_000 },
      );

      return data?.by_employee ?? {};
    } catch (error) {
      console.error('⚠️ fetchCommissions falló:', error.message);
      return {};
    }
  }

  async parseTimesheetCsv(buffer: Buffer): Promise<{
    employee: string;
    total_hours: number;
  }[]> {
    const content = buffer.toString('utf-8');
    const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return [];

    const headers = lines[0].split(',').map(h => h.trim());
    const col = (name: string) => headers.indexOf(name);

    const colEmployee = col('Employee');
    const colHourType = col('Hour Type');
    const colDayDate = col('DayDate');
    const colIn = col('In');
    const colOut = col('Out');
    const colHours = col('Hours');
    const colPaidBreak = col('Paid Break');
    const colUnpaidBreak = col('Unpaid Break');
    const colDayWise = col('DayWiseTotalHours');
    const colTotalHours = col('Total Hours');
    const colTotalPaid = col('TotalPaidBreak');
    const colTotalUnpaid = col('TotalUnpaidBreak');
    const colTotalDayWise = col('TotalDaywiseTotalhours');

    if (colEmployee === -1 || colHours === -1) {
      throw new Error('CSV must have "Employee" and "Hours" columns');
    }

    // ── Parser de hora → minutos desde medianoche ────────────────────────────
    const timeToMinutes = (t: string | null): number | null => {
      if (!t || t === '0') return null;
      const m24 = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (m24) return parseInt(m24[1]) * 60 + parseInt(m24[2]);
      const m12 = t.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
      if (m12) {
        let h = parseInt(m12[1]);
        const m = parseInt(m12[2]);
        const mer = m12[3].toUpperCase();
        if (mer === 'PM' && h !== 12) h += 12;
        if (mer === 'AM' && h === 12) h = 0;
        return h * 60 + m;
      }
      return null;
    };

    type RawInterval = {
      hour_type: string;
      time_in: string | null;
      time_out: string | null;
      time_in_mins: number | null;
      time_out_mins: number | null;
      hours: number;
      paid_break: number;
      unpaid_break: number;
      day_wise_total_hours: number;
      total_hours: number;
      total_paid_break: number;
      total_unpaid_break: number;
      total_day_wise_total_hours: number;
    };

    // ── 1. Agrupar todos los intervalos por (employee, day_date) ─────────────
    const grouped = new Map<string, {
      employee: string;
      day_date: string;
      intervals: RawInterval[];
    }>();

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',');
      const employee = cols[colEmployee]?.trim();
      if (!employee) continue;

      const day_date = this.parseCsvDate(cols[colDayDate]?.trim() ?? '');
      if (!day_date) continue;

      const time_in_raw = cols[colIn]?.trim() || null;
      const time_out_raw = cols[colOut]?.trim() || null;
      const time_in = time_in_raw === '0' ? null : time_in_raw;
      const time_out = time_out_raw === '0' ? null : time_out_raw;
      const hours = parseFloat(cols[colHours]?.trim() ?? '0') || 0;

      const key = `${employee}__${day_date}`;
      if (!grouped.has(key)) grouped.set(key, { employee, day_date, intervals: [] });

      grouped.get(key)!.intervals.push({
        hour_type: cols[colHourType]?.trim() || 'Regular',
        time_in,
        time_out,
        time_in_mins: timeToMinutes(time_in),
        time_out_mins: timeToMinutes(time_out),
        hours: Number.isFinite(hours) ? hours : 0,
        paid_break: parseFloat(cols[colPaidBreak]?.trim() ?? '0') || 0,
        unpaid_break: parseFloat(cols[colUnpaidBreak]?.trim() ?? '0') || 0,
        day_wise_total_hours: parseFloat(cols[colDayWise]?.trim() ?? '0') || 0,
        total_hours: parseFloat(cols[colTotalHours]?.trim() ?? '0') || 0,
        total_paid_break: parseFloat(cols[colTotalPaid]?.trim() ?? '0') || 0,
        total_unpaid_break: parseFloat(cols[colTotalUnpaid]?.trim() ?? '0') || 0,
        total_day_wise_total_hours: parseFloat(cols[colTotalDayWise]?.trim() ?? '0') || 0,
      });
    }

    // ── 2. Consolidar cada grupo en una sola fila ────────────────────────────
    const toUpsert: Partial<Timesheet>[] = [];

    for (const [, { employee, day_date, intervals }] of grouped) {

      // Ordenar por time_in ascendente (nulls al final)
      intervals.sort((a, b) => {
        if (a.time_in_mins === null && b.time_in_mins === null) return 0;
        if (a.time_in_mins === null) return 1;
        if (b.time_in_mins === null) return -1;
        return a.time_in_mins - b.time_in_mins;
      });

      const earliestInterval = intervals.find(iv => iv.time_in_mins !== null);
      const latestInterval = [...intervals].reverse().find(iv => iv.time_out_mins !== null);

      // ── LOGICA PARA LUNCH ──
      let lunch_in: string | null = null;
      let lunch_out: string | null = null;
      let lunch_minutes = 0;

      // Si hay 2 o más turnos en el día, calculamos el lunch basado en el primero y el segundo
      if (intervals.length >= 2) {
        lunch_in = intervals[0].time_out; // Salida del primer turno
        lunch_out = intervals[1].time_in; // Entrada del segundo turno

        if (intervals[0].time_out_mins !== null && intervals[1].time_in_mins !== null) {
          lunch_minutes = intervals[1].time_in_mins - intervals[0].time_out_mins;
          // En caso extremo de que el lunch cruce la medianoche (poco probable, pero seguro)
          if (lunch_minutes < 0) lunch_minutes += (24 * 60);
        }
      }
      // ───────────────────────

      // Sumar minutos exactos (igual que TCW) y redondear solo al final
      // Esto evita el error de 0.01 que ocurre al sumar horas ya redondeadas del CSV
      const totalExactMinutes = intervals.reduce((s, iv) => {
        if (iv.time_in_mins !== null && iv.time_out_mins !== null) {
          let mins = iv.time_out_mins - iv.time_in_mins;
          if (mins < 0) mins += 24 * 60; // cruce de medianoche
          return s + mins;
        }
        return s + iv.hours * 60; // fallback si no hay tiempo exacto
      }, 0);
      const sumHours = parseFloat((totalExactMinutes / 60).toFixed(4)); // 4 decimales para evitar error de redondeo en el total del período
      const sumPaid = parseFloat(intervals.reduce((s, iv) => s + iv.paid_break, 0).toFixed(4));
      const sumUnpaid = parseFloat(intervals.reduce((s, iv) => s + iv.unpaid_break, 0).toFixed(2));
      const last = intervals[intervals.length - 1];

      toUpsert.push({
        employee,
        hour_type: intervals[0].hour_type,
        day_date,
        time_in: earliestInterval?.time_in ?? null,
        time_out: latestInterval?.time_out ?? null,
        lunch_in,
        lunch_out,
        lunch_minutes,
        hours: sumHours,
        paid_break: sumPaid,
        unpaid_break: sumUnpaid,
        day_wise_total_hours: sumHours,
        total_hours: sumHours,
        total_paid_break: sumPaid,
        total_unpaid_break: sumUnpaid,
        total_day_wise_total_hours: sumHours,
      });
    }

    // ── 3. DELETE → INSERT ───────────────────────────────────────────────────
    if (toUpsert.length) {
      const BATCH_DEL = 100;
      for (let i = 0; i < toUpsert.length; i += BATCH_DEL) {
        const chunk = toUpsert.slice(i, i + BATCH_DEL);
        const conditions = chunk.map((_, idx) => `(employee = :emp${idx} AND day_date = :date${idx})`).join(' OR ');
        const params: Record<string, string> = {};
        chunk.forEach((pair, idx) => {
          params[`emp${idx}`] = pair.employee!;
          params[`date${idx}`] = pair.day_date!;
        });

        await this.timesheetRepository
          .createQueryBuilder()
          .delete()
          .from(Timesheet)
          .where(conditions, params)
          .execute();
      }

      const BATCH_INS = 100;
      for (let i = 0; i < toUpsert.length; i += BATCH_INS) {
        await this.timesheetRepository
          .createQueryBuilder()
          .insert()
          .into(Timesheet)
          .values(toUpsert.slice(i, i + BATCH_INS) as Timesheet[])
          .execute();
      }
    }

    // ── 4. Respuesta ─────────────────────────────────────────────────────────
    const saved = await this.timesheetRepository
      .createQueryBuilder('t')
      .select('t.employee', 'employee')
      .addSelect('SUM(t.hours)', 'total_hours')
      .where('t.hours > 0')
      .groupBy('t.employee')
      .orderBy('t.employee', 'ASC')
      .getRawMany();

    return saved.map(row => ({
      employee: row.employee,
      total_hours: parseFloat(parseFloat(row.total_hours).toFixed(2)),
    }));
  }

  private async fetchTcwHours(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
    start_date: string,
    end_date: string,
  ): Promise<Record<string, number>> {
    try {
      const rows = await this.timesheetRepository
        .createQueryBuilder('t')
        .select('t.employee', 'employee')
        .addSelect('SUM(t.hours)', 'total_hours')
        .where('t.day_date >= :start_date::date', { start_date })
        .andWhere('t.day_date <= :end_date::date', { end_date })
        .andWhere('t.hours > 0')
        .groupBy('t.employee')
        .getRawMany();

      console.log(`TCW rows found for range [${start_date} - ${end_date}]:`, rows.length);

      const norm = (s: string) =>
        s.toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z\s]/g, '')
          .replace(/\s+/g, ' ')
          .trim();

      const tokenize = (s: string) => norm(s).split(/\s+/).filter(Boolean);

      const tcwMap = new Map<string, number>();
      for (const row of rows) {
        tcwMap.set(norm(row.employee), parseFloat(row.total_hours));
      }

      const result: Record<string, number> = {};

      for (const emp of employees) {
        const empTokens = tokenize(`${emp.name} ${emp.last_name}`);
        let bestKey: string | null = null;
        let bestScore = 0;

        for (const [csvName] of tcwMap) {
          const csvTokens = tokenize(csvName);
          const matches = empTokens.filter(t => csvTokens.includes(t)).length;
          const score = matches / Math.min(empTokens.length, csvTokens.length);
          if (score > bestScore) { bestScore = score; bestKey = csvName; }
        }

        if (bestKey && bestScore >= 0.75) {
          const hours = tcwMap.get(bestKey)!;
          result[emp.employee_number] = parseFloat(hours.toFixed(2));
          console.log(`✅ TCW match: "${emp.name} ${emp.last_name}" → "${bestKey}" (score: ${bestScore.toFixed(2)}, hours: ${hours})`);
        } else {
          console.log(`⚠️  TCW no match: "${emp.name} ${emp.last_name}" (best: "${bestKey}", score: ${bestScore.toFixed(2)})`);
        }
      }

      return result;
    } catch (error) {
      console.error('⚠️  fetchTcwHours falló:', error.message);
      return {};
    }
  }

  /**
   * One-off matching triggered manually from the Employees admin view (see
   * POST /employees/sync-tcw-nicknames in nova-one-backend): for every
   * system employee, finds the single Time Clock Wizard name — as it has
   * ever appeared, across all uploads, in payroll_timesheets — that clearly
   * identifies them. Reuses the same order/variant-tolerant algorithm as
   * getClockComparisonDetail (buildTcwNameVariants + matchScoreDetail,
   * threshold 0.75), not the cruder single-variant one in fetchTcwHours.
   *
   * Two situations are deliberately treated as "no match", not a guess:
   *   - an employee's own best score ties between 2+ TCW names, or
   *   - the SAME TCW name is the best match for 2+ different employees.
   * Better to leave the nickname blank than write the wrong one.
   */
  async matchEmployeesToTcwNames(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
  ): Promise<{
    matches: Array<{ employee_number: string; tcw_name: string; score: number }>;
    unmatched: string[];
    ambiguous: Array<{ tcw_name: string; employee_numbers: string[] }>;
  }> {
    const rows = await this.timesheetRepository
      .createQueryBuilder('t')
      .select('DISTINCT t.employee', 'employee')
      .where(`t.employee IS NOT NULL AND t.employee <> ''`)
      .getRawMany<{ employee: string }>();

    const tcwNames = rows.map((r) => r.employee).filter(Boolean);

    // employee_number -> best (tcwName, score); only entries whose OWN
    // top score is unambiguous (no tie for #1) make it in here.
    const bestByEmployee = new Map<string, { tcwName: string; score: number }>();
    const unmatched: string[] = [];

    for (const emp of employees) {
      let bestName: string | null = null;
      let bestScore = 0;
      let tie = false;

      for (const tcwName of tcwNames) {
        const score = this.matchScoreDetail(tcwName, `${emp.name} ${emp.last_name}`);
        if (score > bestScore) {
          bestScore = score;
          bestName = tcwName;
          tie = false;
        } else if (score === bestScore && bestScore > 0 && tcwName !== bestName) {
          tie = true;
        }
      }

      if (bestName && bestScore >= 0.75 && !tie) {
        bestByEmployee.set(emp.employee_number, { tcwName: bestName, score: bestScore });
      } else {
        unmatched.push(emp.employee_number);
      }
    }

    // Reverse-group by tcw_name to catch the OTHER kind of ambiguity: two
    // different employees both clearly best-matching the same TCW name.
    const byTcwName = new Map<string, string[]>();
    for (const [employeeNumber, { tcwName }] of bestByEmployee) {
      if (!byTcwName.has(tcwName)) byTcwName.set(tcwName, []);
      byTcwName.get(tcwName)!.push(employeeNumber);
    }

    const matches: Array<{ employee_number: string; tcw_name: string; score: number }> = [];
    const ambiguous: Array<{ tcw_name: string; employee_numbers: string[] }> = [];

    for (const [tcwName, employeeNumbers] of byTcwName) {
      if (employeeNumbers.length === 1) {
        const employeeNumber = employeeNumbers[0];
        matches.push({
          employee_number: employeeNumber,
          tcw_name: tcwName,
          score: bestByEmployee.get(employeeNumber)!.score,
        });
      } else {
        ambiguous.push({ tcw_name: tcwName, employee_numbers: employeeNumbers });
        unmatched.push(...employeeNumbers);
      }
    }

    console.log(
      `matchEmployeesToTcwNames() employees=${employees.length} tcwNames=${tcwNames.length} `
      + `matches=${matches.length} unmatched=${unmatched.length} ambiguous=${ambiguous.length}`,
    );

    return { matches, unmatched, ambiguous };
  }

  async getPayrollData(
    work_schedule: WorkSchedule,
    start_date: string,
    end_date: string,
  ) {
    try {
      const round = (value: number | null | undefined) =>
        Number(Number(value ?? 0).toFixed(2));

      const buildPayrollHoursSummary = (scheduleDetails: any[]) => {
        const summary = {
          authorized_schedule: {
            work_hours: 0,
            lunch_hours: 0,
            total_hours: 0,
          },
          time_clock_wizard: {
            work_hours: 0,
            lunch_hours: 0,
            total_hours: 0,
          },
          activity_report: {
            work_hours: 0,
            lunch_hours: 0,
            total_hours: 0,
            source_days: {
              one: 0,
              vout: 0,
              none: 0,
            },
          },
        };

        for (const day of scheduleDetails || []) {
          const payrollDay = day?.payroll_day ?? {};
          const masterSchedule = day?.master_schedule ?? {};
          const tcw = day?.time_clock_wizard ?? null;
          const activity = day?.activity_report ?? null;

          const authorizedWork = round(
            payrollDay.authorized_hours ?? masterSchedule.worked_hours ?? 0,
          );
          const authorizedLunch = round(
            payrollDay.authorized_lunch_hours ?? masterSchedule.lunch_total_hours ?? 0,
          );

          summary.authorized_schedule.work_hours += authorizedWork;
          summary.authorized_schedule.lunch_hours += authorizedLunch;

          if (tcw) {
            summary.time_clock_wizard.work_hours += round(tcw.worked_hours ?? 0);
            summary.time_clock_wizard.lunch_hours += round(tcw.lunch_total_hours ?? 0);
          }

          if (activity) {
            summary.activity_report.work_hours += round(activity.worked_hours ?? 0);
            summary.activity_report.lunch_hours += round(activity.lunch_total_hours ?? 0);

            if (activity.source === 'one') {
              summary.activity_report.source_days.one += 1;
            } else if (activity.source === 'vout') {
              summary.activity_report.source_days.vout += 1;
            } else {
              summary.activity_report.source_days.none += 1;
            }
          }
        }

        summary.authorized_schedule.work_hours = round(summary.authorized_schedule.work_hours);
        summary.authorized_schedule.lunch_hours = round(summary.authorized_schedule.lunch_hours);
        summary.authorized_schedule.total_hours = round(
          summary.authorized_schedule.work_hours + summary.authorized_schedule.lunch_hours,
        );

        summary.time_clock_wizard.work_hours = round(summary.time_clock_wizard.work_hours);
        summary.time_clock_wizard.lunch_hours = round(summary.time_clock_wizard.lunch_hours);
        summary.time_clock_wizard.total_hours = round(
          summary.time_clock_wizard.work_hours + summary.time_clock_wizard.lunch_hours,
        );

        summary.activity_report.work_hours = round(summary.activity_report.work_hours);
        summary.activity_report.lunch_hours = round(summary.activity_report.lunch_hours);
        summary.activity_report.total_hours = round(
          summary.activity_report.work_hours + summary.activity_report.lunch_hours,
        );

        return summary;
      };

      const buildRealHoursSummary = (
        employeeNumber: string,
        activityDaily: any,
        tcwDaily: any,
      ) => {
        const summary = {
          time_clock_wizard: {
            work_hours: 0,
            lunch_hours: 0,
            total_hours: 0,
            source_days: 0,
          },
          activity_report: {
            work_hours: 0,
            lunch_hours: 0,
            total_hours: 0,
            source_days: {
              one: 0,
              vout: 0,
              none: 0,
            },
          },
        };

        const tcwRows = Object.values(
          tcwDaily?.by_employee?.[employeeNumber] ?? {},
        ) as any[];

        const activityRows = Object.values(
          activityDaily?.merged_by_employee?.[employeeNumber] ?? {},
        ) as any[];

        for (const row of tcwRows) {
          summary.time_clock_wizard.work_hours += round(row?.worked_hours ?? 0);
          summary.time_clock_wizard.lunch_hours += round(row?.lunch_total_hours ?? 0);
          summary.time_clock_wizard.source_days += 1;
        }

        for (const row of activityRows) {
          summary.activity_report.work_hours += round(row?.worked_hours ?? 0);
          summary.activity_report.lunch_hours += round(row?.lunch_total_hours ?? 0);

          const provider = row?.provider ?? row?.source ?? null;

          if (provider === 'one') {
            summary.activity_report.source_days.one += 1;
          } else if (provider === 'vout') {
            summary.activity_report.source_days.vout += 1;
          } else {
            summary.activity_report.source_days.none += 1;
          }
        }

        summary.time_clock_wizard.work_hours = round(summary.time_clock_wizard.work_hours);
        summary.time_clock_wizard.lunch_hours = round(summary.time_clock_wizard.lunch_hours);
        summary.time_clock_wizard.total_hours = round(
          summary.time_clock_wizard.work_hours +
          summary.time_clock_wizard.lunch_hours,
        );

        summary.activity_report.work_hours = round(summary.activity_report.work_hours);
        summary.activity_report.lunch_hours = round(summary.activity_report.lunch_hours);
        summary.activity_report.total_hours = round(
          summary.activity_report.work_hours +
          summary.activity_report.lunch_hours,
        );

        return summary;
      };

      const employees = await this.employeeRepository.find({
        where: { status: 'Active', work_schedule },
        select: {
          employee_number: true,
          name: true,
          last_name: true,
          work_schedule: true,
          type_of_income: true,
          pay_frequency: true,
          receives_comissions: true,
          commissions: true,
          type_of_schedule: true,
          payment_method: true,
          assignment_rate: true,
          btw_rate: true,
          class_c_rate: true,
          cr_rate: true,
          ss_rate: true,
          corporate_rate: true,
          mechanics_rate: true,
          office_maintenance: true,
          rate_office_staff: true,
          amount_bonus: true,
          bonus_type: true,
          type_of_comissions: true,
        },
      });

      const employeeNumbers = employees.map((e) => e.employee_number);
      if (!employeeNumbers.length) return [];

      // Extra Hours se asignan al período por COALESCE(effective_date, date): si tienen
      // fecha efectiva cuenta SOLO si cae en el rango (aunque se hayan hecho antes/después);
      // sin fecha efectiva, por la fecha del evento como siempre. Time Off sigue por date.
      const events = await this.scheduleEventRepository.find({
        where: [
          {
            date: Between(start_date, end_date),
            register: RegisterEnum.TIME_OFF_REQUEST,
            schedule: { employee_number: In(employeeNumbers) },
          },
          {
            date: Between(start_date, end_date),
            effective_date: IsNull(),
            register: RegisterEnum.EXTRA_HOURS,
            schedule: { employee_number: In(employeeNumbers) },
          },
          {
            effective_date: Between(start_date, end_date),
            register: RegisterEnum.EXTRA_HOURS,
            schedule: { employee_number: In(employeeNumbers) },
          },
        ],
        relations: ['schedule'],
      });

      const eventsByEmployee: Record<
        string,
        {
          timeOffHours: number;
          extraHours: number;
          timeOffCount: number;
          extraHoursCount: number;
          timeOffDetails: Array<{
            date: string;
            start: string;
            end: string;
            total_hours: number;
          }>;
          extraHoursDetails: Array<{
            date: string;
            start: string;
            end: string;
            total_hours: number;
            effective_date: string | null;
            from_other_period: boolean;
          }>;
        }
      > = {};

      for (const event of events) {
        const empNumber = event.schedule.employee_number;

        if (!eventsByEmployee[empNumber]) {
          eventsByEmployee[empNumber] = {
            timeOffHours: 0,
            extraHours: 0,
            timeOffCount: 0,
            extraHoursCount: 0,
            timeOffDetails: [],
            extraHoursDetails: [],
          };
        }

        if (!event.start || !event.end) {
          continue;
        }

        const rawHours = this.calculateHours(event.start, event.end);
        const formattedStart = this.formatToChicago(event.date, event.start);
        const formattedEnd = this.formatToChicago(event.date, event.end);

        if (event.register === RegisterEnum.TIME_OFF_REQUEST) {
          const appliedHours = Math.min(rawHours, 8);

          eventsByEmployee[empNumber].timeOffHours += appliedHours;
          eventsByEmployee[empNumber].timeOffCount += 1;
          eventsByEmployee[empNumber].timeOffDetails.push({
            date: event.date,
            start: formattedStart,
            end: formattedEnd,
            total_hours: Number(appliedHours.toFixed(2)),
          });
        } else if (event.register === RegisterEnum.EXTRA_HOURS) {
          eventsByEmployee[empNumber].extraHours += rawHours;
          eventsByEmployee[empNumber].extraHoursCount += 1;
          eventsByEmployee[empNumber].extraHoursDetails.push({
            date: event.date,
            start: formattedStart,
            end: formattedEnd,
            total_hours: Number(rawHours.toFixed(2)),
            effective_date: event.effective_date ?? null,
            from_other_period: event.date < start_date || event.date > end_date,
          });
        }
      }

      const masterSchedules = await this.scheduleRepo.find({
        where: { employee_number: In(employeeNumbers) },
        relations: ['fixed', 'events'],
      });

      const scheduleMap = new Map(
        masterSchedules.map((schedule) => [schedule.employee_number, schedule]),
      );

      const empList = employees.map((e) => ({
        employee_number: e.employee_number,
        name: e.name,
        last_name: e.last_name,
      }));

      const [
        advancedByEmployee,
        activityDaily,
        tcwDaily,
        holidaysInRange,
        compensationMap,
        ratesMap,
        commissionsMap,
      ] = await Promise.all([
        this.fetchAdvancedRequests(start_date, end_date),
        this.fetchActivityReportDailyData(empList, start_date, end_date),
        this.fetchTcwDailyData(empList, start_date, end_date),
        this.fetchHolidaysInRange(start_date, end_date),
        this.fetchCompensations(employeeNumbers, start_date, end_date),
        this.fetchRatesByDateRange(start_date, end_date),
        this.fetchCommissions(employeeNumbers, start_date, end_date),
      ]);

      const holidaysNormalized = holidaysInRange.map((holiday) => ({
        id: holiday.id,
        name: holiday.name,
        date: holiday.date,
        authorized_hours: holiday.authorized_hours,
      }));

      const result = employees.map((emp) => {
        const employeeNumber = emp.employee_number;
        const master = scheduleMap.get(employeeNumber);
        const metrics = this.calculateMasterMetrics(master, start_date, end_date);
        const rawRates = ratesMap.get(employeeNumber) || [];

        const effective_rates = this.buildEffectiveRates(
          metrics.daily_details || [],
          rawRates,
        );

        const enrichedScheduleDetails = this.enrichScheduleDetailsWithRate(
          metrics.daily_details || [],
          rawRates,
        );

        const scheduleDetailsWithHolidayFlag = this.markScheduleDetailsAsHoliday(
          enrichedScheduleDetails,
          holidaysNormalized,
        );

        const totalAuthorizedHoursForPeriod = Number(
          metrics.total_authorized_hours ?? 0,
        );

        let schedule_details = scheduleDetailsWithHolidayFlag.map((day) => {
          const currentDay: any = day;

          const activityDay =
            activityDaily.merged_by_employee?.[employeeNumber]?.[currentDay.date] ??
            null;

          const tcwDay =
            tcwDaily.by_employee?.[employeeNumber]?.[currentDay.date] ?? null;

          const authorizedHours = round(currentDay.total_hours ?? 0);
          const authorizedLunchHours = round(currentDay.lunch_hours ?? 0);

          const preferredSource = this.resolvePreferredPayrollSource(
            tcwDay,
            activityDay,
          );

          const attendanceSource: AttendanceSource = preferredSource.provider;

          const selectedRealDay = preferredSource.day;

          const realWorkedHours = round(selectedRealDay?.worked_hours ?? 0);
          const realLunchHours = round(selectedRealDay?.lunch_total_hours ?? 0);

          const internalRatePerHour =
            totalAuthorizedHoursForPeriod > 0
              ? Number(currentDay.period_rate ?? 0) / totalAuthorizedHoursForPeriod
              : 0;

          const displayRatePerHour = round(currentDay.rate_per_hour ?? 0);

          let payableHours = 0;

          // HOLIDAY con schedule:
          // no depende de TCW ni Activity, se paga lo autorizado por schedule
          if (currentDay.is_holiday) {
            payableHours = authorizedHours;
          } else {
            const payableMeta = this.calculatePayableHoursByScheduleRule({
              strict: currentDay.strict ?? false,
              authorized_hours: authorizedHours,
              authorized_lunch_hours: authorizedLunchHours,
              master_shift_start: currentDay.start ?? null,
              master_shift_end: currentDay.end ?? null,
              real_shift_start: selectedRealDay?.shift_start ?? null,
              real_shift_end: selectedRealDay?.shift_end ?? null,
              real_worked_hours: realWorkedHours,
              real_lunch_hours: realLunchHours,
            });

            payableHours = round(payableMeta.payable_hours);
          }

          const dayPayableAmount = round(payableHours * internalRatePerHour);

          const masterScheduledHours = round(
            Number(currentDay.total_hours ?? 0) +
            Number(currentDay.lunch_hours ?? 0),
          );

          const {
            start,
            end,
            source,
            strict,
            lunch_start,
            lunch_end,
            lunch_hours,
            total_hours,
            calculated_total,
            internal_rate_per_hour,
            day_payable_amount,
            rate_id,
            type,
            type_of_rate,
            period_rate,
            rate_per_hour,
            ...restDay
          } = currentDay;

          return {
            ...restDay,
            payroll_day: {
              rate_id: rate_id ?? null,
              type: type ?? null,
              type_of_rate: type_of_rate ?? null,
              period_rate: round(period_rate ?? 0),
              internal_rate_per_hour: internalRatePerHour,
              rate_per_hour: displayRatePerHour,
              authorized_hours: authorizedHours,
              authorized_lunch_hours: authorizedLunchHours,
              real_worked_hours: realWorkedHours,
              real_lunch_hours: realLunchHours,
              attendance_source: currentDay.is_holiday
                ? 'holiday_schedule'
                : ((attendanceSource ?? 'none') as AttendanceSourceOutput),

              payable_hours_source: this.resolvePayableHoursSource({
                isHoliday: Boolean(currentDay.is_holiday),
                holidayMode: currentDay.is_holiday ? 'schedule' : null,
                attendanceSource,
                authorizedHours,
                payableHours,
              }),
              payable_hours: payableHours,
              day_payable_amount: dayPayableAmount,
            },
            master_schedule: {
              source: source ?? null,
              strict: strict ?? null,
              shift_start: start ?? null,
              shift_end: end ?? null,
              lunch_start: lunch_start ?? null,
              lunch_end: lunch_end ?? null,
              lunch_total_hours: round(lunch_hours ?? 0),
              scheduled_hours: masterScheduledHours,
              worked_hours: authorizedHours,
            },
            activity_report: activityDay
              ? {
                source: activityDay.provider ?? null,
                employee_name: activityDay.employee_name ?? null,
                shift_start: activityDay.shift_start ?? null,
                shift_end: activityDay.shift_end ?? null,
                lunch_start: activityDay.lunch_start ?? null,
                lunch_end: activityDay.lunch_end ?? null,
                lunch_total_hours: round(activityDay.lunch_total_hours ?? 0),
                scheduled_hours: round(activityDay.scheduled_hours ?? 0),
                worked_hours: round(activityDay.worked_hours ?? 0),
              }
              : null,
            time_clock_wizard: tcwDay
              ? {
                employee_name: tcwDay.employee_name ?? null,
                shift_start: tcwDay.shift_start ?? null,
                shift_end: tcwDay.shift_end ?? null,
                lunch_start: tcwDay.lunch_start ?? null,
                lunch_end: tcwDay.lunch_end ?? null,
                lunch_total_hours: round(tcwDay.lunch_total_hours ?? 0),
                scheduled_hours: round(tcwDay.scheduled_hours ?? 0),
                worked_hours: round(tcwDay.worked_hours ?? 0),
                records_count: Number(tcwDay.records_count ?? 0),
                missing_clock_out: Boolean(tcwDay.missing_clock_out),
              }
              : null,
          };
        });

        const holidayFallbackDetails = this.buildHolidayFallbackScheduleDetails({
          holidays: holidaysNormalized,
          existingScheduleDetails: schedule_details,
          baseScheduleDetailsForRate: metrics.daily_details || [],
          rates: rawRates,
        });

        schedule_details = [...schedule_details, ...holidayFallbackDetails].sort(
          (a, b) => a.date.localeCompare(b.date),
        );

        const enrichedTimeOffDetails = this.enrichEventDetailsWithRate(
          eventsByEmployee[employeeNumber]?.timeOffDetails ?? [],
          rawRates,
          metrics.daily_details || [],
          schedule_details,
        );

        // El rate se resuelve con la fecha de PAGO (effective_date, que siempre cae en el
        // período); la fecha mostrada sigue siendo la de cuando se trabajó.
        const extraDetailsForRate = eventsByEmployee[employeeNumber]?.extraHoursDetails ?? [];
        const enrichedExtraHoursDetails = this.enrichEventDetailsWithRate(
          extraDetailsForRate.map((d) => ({ ...d, date: d.effective_date ?? d.date })),
          rawRates,
          metrics.daily_details || [],
          schedule_details,
        ).map((d, i) => ({ ...d, date: extraDetailsForRate[i].date }));

        const enrichedHolidays = this.enrichHolidaysWithRate(
          holidaysNormalized,
          rawRates,
          metrics.daily_details || [],
        );

        const payrollHoursSummary = buildPayrollHoursSummary(schedule_details);
        const realHoursSummary = buildRealHoursSummary(
          employeeNumber,
          activityDaily,
          tcwDaily,
        );

        const days_amount = round(
          (schedule_details || []).reduce(
            (sum, day) => sum + Number(day?.payroll_day?.day_payable_amount ?? 0),
            0,
          ),
        );

        const time_off_amount = round(
          -this.sumCalculatedTotals(enrichedTimeOffDetails),
        );

        const extra_hours_amount = round(
          this.sumCalculatedTotals(enrichedExtraHoursDetails),
        );

        const compensations_in_favor_amount = this.sumCompensations(
          compensationMap[employeeNumber]?.in_favor ?? [],
        );

        const compensations_to_deduct_amount = round(
          -this.sumCompensations(
            compensationMap[employeeNumber]?.to_deduct ?? [],
          ),
        );

        const commissions_amount = this.sumCommissions(
          commissionsMap[employeeNumber] ?? [],
        );

        const advanced_amount = round(
          -(advancedByEmployee[employeeNumber]?.total_advanced ?? 0),
        );

        const total_payroll_amount = round(
          days_amount +
          time_off_amount +
          extra_hours_amount +
          compensations_in_favor_amount +
          compensations_to_deduct_amount +
          commissions_amount +
          advanced_amount,
        );

        const validRate = (() => {
          // Todos los seasonals que se cruzan con el período del payroll
          const matchingSeasonals = (rawRates || [])
            .filter(
              (r) =>
                r.type_of_rate === 'variable' &&
                r.startDate &&
                r.endDate &&
                r.startDate! <= end_date &&
                r.endDate! >= start_date,
            )
            .sort((a, b) => (a.startDate! > b.startDate! ? 1 : -1));

          return {
            seasonal_rates: matchingSeasonals.map((r) => ({
              amount: r.rate,
              start_date: r.startDate,
              end_date: r.endDate,
              season: r.type,
            })),
            office_rate: {
              amount: (emp as any).rate_office_staff ?? 0,
            },
          };
        })();

        return {
          ...emp,
          authorized_hours: metrics.total_authorized_hours,
          period: {
            start_date,
            end_date,
          },
          days_worked: metrics.days_worked_count,
          schedule_details,
          effective_rates,
          valid_rate: validRate,
          time_off: {
            total_requests: eventsByEmployee[employeeNumber]?.timeOffCount ?? 0,
            total_hours: round(eventsByEmployee[employeeNumber]?.timeOffHours ?? 0),
            details: enrichedTimeOffDetails,
          },
          extra_hours: {
            total_requests: eventsByEmployee[employeeNumber]?.extraHoursCount ?? 0,
            total_hours: round(eventsByEmployee[employeeNumber]?.extraHours ?? 0),
            details: enrichedExtraHoursDetails,
          },
          advanced_requests: {
            total_requests:
              advancedByEmployee[employeeNumber]?.requests_count ?? 0,
            total_amount: round(
              advancedByEmployee[employeeNumber]?.total_advanced ?? 0,
            ),
            details: advancedByEmployee[employeeNumber]?.details ?? [],
          },
          holidays_in_range: enrichedHolidays,
          compensation_summary: {
            in_favor: compensationMap[employeeNumber]?.in_favor ?? [],
            to_deduct: compensationMap[employeeNumber]?.to_deduct ?? [],
          },
          commissions_summary: commissionsMap[employeeNumber] ?? [],
          payroll_totals: {
            schedule_summary_hours: payrollHoursSummary,
            real_summary_hours: realHoursSummary,
            days_amount,
            time_off_amount,
            extra_hours_amount,
            compensations_in_favor_amount,
            compensations_to_deduct_amount,
            commissions_amount,
            advanced_amount,
            total_payroll_amount,
          },
        };
      });

      return result;
    } catch (error) {
      console.error('Error en getPayrollData:', error);

      if (error instanceof BadRequestException) {
        throw error;
      }

      throw new InternalServerErrorException(
        `Error al obtener datos de payroll: ${error.message}`,
      );
    }
  }

  private markScheduleDetailsAsHoliday(
    scheduleDetails: Array<{
      date: string;
      start: string;
      end: string;
      source: string;
      strict?: boolean | null;
      lunch_start?: string | null;
      lunch_end?: string | null;
      lunch_hours: number;
      total_hours: number;
      rate_id?: number | null;
      type?: string | null;
      type_of_rate?: 'variable' | 'non_variable' | null;
      period_rate?: number;
      rate_per_hour?: number;
      calculated_total?: number;
      [key: string]: any;
    }>,
    holidays: Array<{
      id: string;
      name: string;
      date: string;
    }>,
  ) {
    const holidaysByDate = new Map<
      string,
      Array<{
        id: string;
        name: string;
        date: string;
      }>
    >();

    for (const holiday of holidays || []) {
      if (!holiday?.date) continue;

      if (!holidaysByDate.has(holiday.date)) {
        holidaysByDate.set(holiday.date, []);
      }

      holidaysByDate.get(holiday.date)!.push({
        id: holiday.id,
        name: holiday.name,
        date: holiday.date,
      });
    }

    return (scheduleDetails || []).map((day) => {
      const matchedHolidays = holidaysByDate.get(day.date) || [];

      return {
        ...day,
        is_holiday: matchedHolidays.length > 0,
        holiday_id: matchedHolidays.length ? matchedHolidays[0].id : null,
        holiday_name: matchedHolidays.length ? matchedHolidays[0].name : null,
        holiday_names: matchedHolidays.map((h) => h.name),
      };
    });
  }


  private buildPayableDayBreakdown(
    effectiveRates: Array<{
      rate_id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      period_rate: number;
      range_start: string | null;
      range_end: string | null;
      authorized_hours: number;
      rate_per_hour: number;
    }>,
    authorizedHours: number,
    tcwHours: number | null,
  ) {
    const totalAuthorizedHours = Number(authorizedHours ?? 0);
    const totalTcwHours = Number(tcwHours ?? 0);

    const payableHours = Number(
      Math.min(totalTcwHours > 0 ? totalTcwHours : 0, totalAuthorizedHours).toFixed(2),
    );

    if (!effectiveRates?.length || totalAuthorizedHours <= 0 || payableHours <= 0) {
      return {
        payable_hours: payableHours,
        breakdown: [],
        total_days_amount: 0,
      };
    }

    const breakdown = effectiveRates.map((item) => {
      const authorizedHoursInPeriod = Number(item.authorized_hours ?? 0);
      const weight =
        totalAuthorizedHours > 0 ? authorizedHoursInPeriod / totalAuthorizedHours : 0;

      const payableHoursInPeriod = Number((payableHours * weight).toFixed(2));
      const calculatedPayment = Number(
        (payableHoursInPeriod * Number(item.rate_per_hour ?? 0)).toFixed(2),
      );

      return {
        rate_id: item.rate_id,
        type: item.type,
        type_of_rate: item.type_of_rate,
        period_rate: Number(item.period_rate ?? 0),
        range_start: item.range_start,
        range_end: item.range_end,
        authorized_hours: Number(authorizedHoursInPeriod.toFixed(2)),
        payable_hours: payableHoursInPeriod,
        rate_per_hour: Number(Number(item.rate_per_hour ?? 0).toFixed(2)),
        calculated_payment: calculatedPayment,
      };
    });

    const totalDaysAmount = Number(
      breakdown.reduce((sum, item) => sum + Number(item.calculated_payment ?? 0), 0).toFixed(2),
    );

    return {
      payable_hours: payableHours,
      breakdown,
      total_days_amount: totalDaysAmount,
    };
  }

  private sumCalculatedTotals(items: Array<{ calculated_total?: number }>) {
    return Number(
      (items || [])
        .reduce((sum, item) => sum + Number(item.calculated_total ?? 0), 0)
        .toFixed(2),
    );
  }

  private sumCompensations(
    items: Array<{
      amount?: number;
      installment?: {
        amount?: number;
      } | null;
    }>,
  ) {
    return Number(
      (items || [])
        .reduce((sum, item) => {
          const value =
            item?.installment?.amount != null
              ? Number(item.installment.amount)
              : Number(item.amount ?? 0);

          return sum + value;
        }, 0)
        .toFixed(2),
    );
  }

  private resolveEffectiveRateByDate(
    workDate: string,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
    scheduleDetails: Array<{
      date: string;
      total_hours: number;
      [key: string]: any;
    }>,
  ) {
    const matchedRate = this.resolveRateForDate(workDate, rates);

    if (!matchedRate) {
      return null;
    }

    const totalAuthorizedHours = Number(
      (scheduleDetails || [])
        .reduce((sum, day) => sum + Number(day.total_hours ?? 0), 0)
        .toFixed(2),
    );

    const periodRate = Number(matchedRate.rate ?? 0);
    const internalRatePerHour =
      totalAuthorizedHours > 0
        ? periodRate / totalAuthorizedHours
        : 0;

    return {
      rate_id: matchedRate.id,
      type: matchedRate.type,
      type_of_rate: matchedRate.type_of_rate,
      period_rate: Number(periodRate.toFixed(2)),
      range_start: matchedRate.startDate,
      range_end: matchedRate.endDate,
      total_authorized_hours: totalAuthorizedHours,

      // solo para cálculo interno
      internal_rate_per_hour: internalRatePerHour,

      // solo para mostrar en API
      rate_per_hour: Number(internalRatePerHour.toFixed(2)),
    };
  }

  private enrichScheduleDetailsWithRate(
    scheduleDetails: Array<{
      date: string;
      start: string;
      end: string;
      source: string;
      lunch_hours: number;
      total_hours: number;
      [key: string]: any;
    }>,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
  ) {
    return (scheduleDetails || []).map((day) => {
      const rateInfo = this.resolveEffectiveRateByDate(day.date, rates, scheduleDetails);

      return {
        ...day,
        rate_id: rateInfo?.rate_id ?? null,
        type: rateInfo?.type ?? null,
        type_of_rate: rateInfo?.type_of_rate ?? null,
        period_rate: rateInfo?.period_rate ?? 0,
        rate_per_hour: rateInfo?.rate_per_hour ?? 0,
        calculated_total: Number(
          (Number(day.total_hours ?? 0) * Number(rateInfo?.rate_per_hour ?? 0)).toFixed(2),
        ),
      };
    });
  }

  private enrichEventDetailsWithRate(
    details: Array<{
      date: string;
      start: string;
      end: string;
      total_hours: number;
      [key: string]: any;
    }>,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
    scheduleDetails: Array<{
      date: string;
      total_hours: number;
      [key: string]: any;
    }>,
    scheduleDetailsWithPayroll: Array<{
      date: string;
      payroll_day?: {
        rate_id?: number | null;
        type?: string | null;
        type_of_rate?: 'variable' | 'non_variable' | null;
        period_rate?: number;
        internal_rate_per_hour?: number;
        rate_per_hour?: number;
      } | null;
      [key: string]: any;
    }> = [],
  ) {
    return (details || []).map((item) => {
      const matchedScheduleDay = (scheduleDetailsWithPayroll || []).find(
        (day) => day.date === item.date,
      );

      const payrollDay = matchedScheduleDay?.payroll_day ?? null;

      const fallbackRateInfo = this.resolveEffectiveRateByDate(
        item.date,
        rates,
        scheduleDetails,
      );

      const hours = Number(item.total_hours ?? 0);

      const rate_id = payrollDay?.rate_id ?? fallbackRateInfo?.rate_id ?? null;
      const type = payrollDay?.type ?? fallbackRateInfo?.type ?? null;
      const type_of_rate =
        payrollDay?.type_of_rate ?? fallbackRateInfo?.type_of_rate ?? null;

      const period_rate = Number(
        payrollDay?.period_rate ?? fallbackRateInfo?.period_rate ?? 0,
      );

      // ESTA ES LA IMPORTANTE PARA CÁLCULO CONTABLE
      const internal_rate_per_hour = Number(
        payrollDay?.internal_rate_per_hour ??
        fallbackRateInfo?.internal_rate_per_hour ??
        0,
      );

      // ESTA ES SOLO PARA MOSTRAR EN RESPUESTA
      const rate_per_hour = Number(
        payrollDay?.rate_per_hour ?? fallbackRateInfo?.rate_per_hour ?? 0,
      );

      return {
        ...item,
        rate_id,
        type,
        type_of_rate,
        period_rate,
        internal_rate_per_hour,
        rate_per_hour,
        calculated_total: Number((hours * internal_rate_per_hour).toFixed(2)),
      };
    });
  }

  private enrichHolidaysWithRate(
    holidays: Array<{
      id: string;
      name: string;
      date: string;
      [key: string]: any;
    }>,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
    scheduleDetails: Array<{
      date: string;
      total_hours: number;
      [key: string]: any;
    }>,
  ) {
    return (holidays || []).map((holiday) => {
      const rateInfo = this.resolveEffectiveRateByDate(holiday.date, rates, scheduleDetails);
      const matchedDay = (scheduleDetails || []).find((d) => d.date === holiday.date);
      const hours = Number(matchedDay?.total_hours ?? 0);

      return {
        ...holiday,
        total_hours: hours,
        rate_id: rateInfo?.rate_id ?? null,
        type: rateInfo?.type ?? null,
        type_of_rate: rateInfo?.type_of_rate ?? null,
        period_rate: rateInfo?.period_rate ?? 0,
        rate_per_hour: rateInfo?.rate_per_hour ?? 0,
        calculated_total: Number((hours * (rateInfo?.rate_per_hour ?? 0)).toFixed(2)),
      };
    });
  }

  private async fetchRatesByDateRange(start_date: string, end_date: string) {
    const baseUrl = process.env.ACCOUNTING_API;

    if (!baseUrl) {
      console.warn('⚠️ fetchRatesByDateRange: ACCOUNTING_API no está definida, retornando mapa vacío');
      return new Map();
    }

    try {
      const response = await axios.get(`${baseUrl}/rate-season/range`, {
        params: {
          startDate: start_date,
          endDate: end_date,
        },
      });

      const rows = response?.data?.data ?? [];

      const ratesMap = new Map<
        string,
        Array<{
          id: number;
          type: string | null;
          type_of_rate: 'variable' | 'non_variable';
          rate: number;
          startDate: string | null;
          endDate: string | null;
        }>
      >();

      for (const row of rows) {
        const employeeNumber = row.employeeNumber;
        if (!employeeNumber) continue;

        const rates = Array.isArray(row.rates)
          ? row.rates.map((r: any) => ({
            id: Number(r.id),
            type: r.type ?? null,
            type_of_rate: r.type_of_rate,
            rate: Number(r.rate ?? 0),
            startDate: r.startDate ?? null,
            endDate: r.endDate ?? null,
          }))
          : [];

        ratesMap.set(employeeNumber, rates);
      }

      return ratesMap;
    } catch (error: any) {
      console.error('⚠️ fetchRatesByDateRange falló:', error.message);
      return new Map();
    }
  }

  private resolveRateForDate(
    workDate: string,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
  ) {
    if (!Array.isArray(rates) || rates.length === 0) {
      return null;
    }

    const variableMatch = rates.find((rate) => {
      if (rate.type_of_rate !== 'variable') return false;
      if (!rate.startDate || !rate.endDate) return false;

      return workDate >= rate.startDate && workDate <= rate.endDate;
    });

    if (variableMatch) {
      return variableMatch;
    }

    const fixedMatch = rates.find((rate) => rate.type_of_rate === 'non_variable');
    return fixedMatch || null;
  }

  private buildEffectiveRates(
    scheduleDetails: Array<{
      date: string;
      total_hours: number;
      [key: string]: any;
    }>,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
  ) {
    const totalAuthorizedHours = Number(
      (scheduleDetails || [])
        .reduce((sum, day) => sum + Number(day.total_hours ?? 0), 0)
        .toFixed(2),
    );

    const grouped = new Map<
      string,
      {
        rate_id: number;
        type: string | null;
        type_of_rate: 'variable' | 'non_variable';
        period_rate: number;
        range_start: string | null;
        range_end: string | null;
        authorized_hours: number;
        rate_per_hour_raw: number;
      }
    >();

    for (const day of scheduleDetails || []) {
      const workDate = day.date;
      const dayHours = Number(day.total_hours ?? 0);

      if (!workDate || dayHours <= 0) continue;

      const matchedRate = this.resolveRateForDate(workDate, rates);
      if (!matchedRate) continue;

      const key = String(matchedRate.id);

      if (!grouped.has(key)) {
        const periodRate = Number(matchedRate.rate ?? 0);

        grouped.set(key, {
          rate_id: matchedRate.id,
          type: matchedRate.type,
          type_of_rate: matchedRate.type_of_rate,
          period_rate: periodRate,
          range_start: matchedRate.startDate,
          range_end: matchedRate.endDate,
          authorized_hours: 0,
          rate_per_hour_raw:
            totalAuthorizedHours > 0
              ? periodRate / totalAuthorizedHours
              : 0,
        });
      }

      const current = grouped.get(key)!;
      current.authorized_hours += dayHours;
    }

    return Array.from(grouped.values()).map((item) => ({
      rate_id: item.rate_id,
      type: item.type,
      type_of_rate: item.type_of_rate,
      period_rate: Number(item.period_rate.toFixed(2)),
      range_start: item.range_start,
      range_end: item.range_end,
      authorized_hours: Number(item.authorized_hours.toFixed(2)),
      rate_per_hour_raw: item.rate_per_hour_raw,
      rate_per_hour: Number(item.rate_per_hour_raw.toFixed(4)),
    }));
  }

  private buildRateBreakdown(
    scheduleDetails: Array<{
      date: string;
      total_hours: number;
      [key: string]: any;
    }>,
    rates: Array<{
      id: number;
      type: string | null;
      type_of_rate: 'variable' | 'non_variable';
      rate: number;
      startDate: string | null;
      endDate: string | null;
    }>,
  ) {
    const breakdownMap = new Map<
      string,
      {
        rate_id: number;
        type: string | null;
        type_of_rate: 'variable' | 'non_variable';
        rate_per_hour: number;
        range_start: string | null;
        range_end: string | null;
        authorized_hours: number;
        subtotal: number;
      }
    >();

    for (const day of scheduleDetails || []) {
      const workDate = day.date;
      const authorizedHours = Number(day.total_hours ?? 0);

      if (!workDate || authorizedHours <= 0) continue;

      const matchedRate = this.resolveRateForDate(workDate, rates);
      if (!matchedRate) continue;

      const key = String(matchedRate.id);

      if (!breakdownMap.has(key)) {
        breakdownMap.set(key, {
          rate_id: matchedRate.id,
          type: matchedRate.type,
          type_of_rate: matchedRate.type_of_rate,
          rate_per_hour: Number(matchedRate.rate ?? 0),
          range_start: matchedRate.startDate,
          range_end: matchedRate.endDate,
          authorized_hours: 0,
          subtotal: 0,
        });
      }

      const current = breakdownMap.get(key)!;
      current.authorized_hours += authorizedHours;
      current.subtotal += authorizedHours * current.rate_per_hour;
    }

    return Array.from(breakdownMap.values()).map((item) => ({
      ...item,
      authorized_hours: Number(item.authorized_hours.toFixed(2)),
      subtotal: Number(item.subtotal.toFixed(2)),
    }));
  }

  // ---------------------------------------------------------
  // FUNCIONES PRIVADAS DE APOYO (Agrega estas debajo de getPayrollData)
  // ---------------------------------------------------------

  // Devuelve, de una lista de horas "HH:mm[:ss]", la más tardía (o null si ninguna es parseable).
  // Se usa como fallback del end de una Absence "abierta" (sin end — solo existen registros
  // históricos así; hoy el end es obligatorio): el fin es el fin del último Work Shift del día.
  private latestEndTime(times: Array<string | null | undefined>): string | null {
    let best: string | null = null;
    let bestMin = -1;
    for (const t of times) {
      const m = this.timeToMinutes(t);
      if (m !== null && m > bestMin) {
        bestMin = m;
        best = t as string;
      }
    }
    return best;
  }

  // Regla recurrente (Fixed) solo aplica dentro de su vigencia. Si venció el 10
  // de mayo, del 11 en adelante ya no existe y no debe pagarse. Compartido por
  // calculateMasterMetrics (Work Shift/Lunch) y resolveDayLunchWindow.
  private isFixedRuleActiveOn(f: FixedSchedule, dateStr: string): boolean {
    return (!f.start_date || f.start_date <= dateStr) && (!f.end_date || f.end_date >= dateStr);
  }

  // ISO weekday (1=Lun … 7=Dom) de una fecha 'YYYY-MM-DD'. fixed_schedule.weekdays
  // se guarda en ISO, mientras que Date.getDay() devuelve 0=Dom … 6=Sáb.
  private isoDayOfWeek(dateStr: string): number {
    const jsDay = new Date(`${dateStr}T00:00:00`).getDay();
    return jsDay === 0 ? 7 : jsDay;
  }

  // Lunch efectivo de un empleado en una fecha puntual: gana el evento puntual
  // (register Lunch ese día); si no hay, se usa la regla Fixed recurrente. Esto
  // importa porque el setup por defecto crea el Lunch como RECURRENTE: un turno
  // variable ese día igual tiene que descontarlo. Extraído de
  // calculateMasterMetrics (2026-09-02) para reusarlo con Holiday Work en
  // getPayrollSummary — ver holidays-mandatory-field.
  private resolveDayLunchWindow(
    schedule: EmployeeSchedule | undefined,
    dateStr: string,
    dayOfWeek: number,
  ): { start: string | null; end: string | null } {
    if (!schedule) return { start: null, end: null };

    const eventLunch = schedule.events?.find(
      (e) => e.date === dateStr && e.register === RegisterEnum.LUNCH,
    );

    const fixedLunchRule = schedule.fixed?.find(
      (f) =>
        f.weekdays.includes(dayOfWeek) &&
        f.register === 'Lunch' &&
        this.isFixedRuleActiveOn(f, dateStr),
    );

    const hasEventLunchRaw = Boolean(eventLunch?.start && eventLunch?.end);
    const start = hasEventLunchRaw
      ? this.formatToChicago(dateStr, eventLunch!.start)
      : (fixedLunchRule?.start ?? null);
    const end = hasEventLunchRaw
      ? this.formatToChicago(dateStr, eventLunch!.end)
      : (fixedLunchRule?.end ?? null);

    return { start, end };
  }

  private calculateMasterMetrics(schedule: EmployeeSchedule | undefined, start: string, end: string) {
    let totalHours = 0;
    let daysWorked = 0;

    const dailyDetails: Array<{
      date: string;
      start: string;
      end: string;
      source: string;
      strict?: boolean | null;
      lunch_start?: string | null;
      lunch_end?: string | null;
      lunch_hours: number;
      outage_hours: number;
      total_hours: number;
    }> = [];

    // Un registro por evento de Outage (no por día) — es lo que alimenta el box de detalle
    // "Outage" del PDF, igual que time_off_details/extra_hours_details.
    const outageDetails: Array<{
      date: string;
      start: string;
      end: string;
      total_hours: number;
      reason: string | null;
    }> = [];

    if (!schedule) {
      return {
        total_authorized_hours: 0,
        days_worked_count: 0,
        daily_details: [],
        outage_details: [],
      };
    }

    const startDate = new Date(`${start}T00:00:00`);
    const endDate = new Date(`${end}T00:00:00`);

    const diffTime = Math.abs(endDate.getTime() - startDate.getTime());
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    for (let i = 0; i <= diffDays; i++) {
      const currentDay = new Date(startDate);
      currentDay.setDate(currentDay.getDate() + i);

      const dateStr = currentDay.toISOString().split('T')[0];
      // fixed_schedule.weekdays se guarda en ISO (1=Lun … 7=Dom), mientras que
      // getDay() devuelve 0=Dom … 6=Sáb. Sin convertir, los horarios fijos de
      // domingo nunca hacían match y no se pagaban.
      const jsDay = currentDay.getDay();
      const dayOfWeek = jsDay === 0 ? 7 : jsDay;

      let hoursToday = 0;
      let lunchDeducted = 0;
      let outageHours = 0;
      let source = '';
      let shiftStart = '';
      let shiftEnd = '';
      let strict: boolean | null = null;
      let lunchStart: string | null = null;
      let lunchEnd: string | null = null;

      const eventShifts = (schedule.events ?? []).filter(
        (e) => e.date === dateStr && e.register === RegisterEnum.WORK_SHIFT && e.start && e.end,
      );

      // Lunch efectivo del día (evento puntual gana sobre la regla recurrente) —
      // extraído a resolveDayLunchWindow() para reusarlo también con Holiday Work
      // en getPayrollSummary (2026-09-02, ver holidays-mandatory-field).
      const { start: dayLunchStart, end: dayLunchEnd } = this.resolveDayLunchWindow(
        schedule,
        dateStr,
        dayOfWeek,
      );
      // Outage del día: es una DEDUCCIÓN INDEPENDIENTE (mismo tratamiento que Time Off
      // Request) — NO se resta de las horas de Work Shift, se descuenta aparte a nivel de
      // Total/Payroll. Solo necesita el Work Shift del día como fallback de `end` cuando el
      // Outage está "abierto" (sin end — razones 'No Internet'/'Power Outage').
      const dayOutages = (schedule.events ?? []).filter(
        (e) => e.date === dateStr && e.register === RegisterEnum.ABSENCE && e.start,
      );

      let dayShifts: Array<{ customer: string | null; hours: number }> = [];
      let fallbackOutageEnd: string | null = null;

      if (eventShifts.length > 0) {
        // El descuento se evalúa turno por turno: el flag includes_lunch vive
        // en el turno, no en el día.
        lunchDeducted = Number(
          eventShifts
            .reduce(
              (sum, es) =>
                sum +
                this.lunchHoursForShift(
                  this.formatToChicago(dateStr, es.start),
                  this.formatToChicago(dateStr, es.end),
                  !!es.includes_lunch,
                  dayLunchStart,
                  dayLunchEnd,
                ),
              0,
            )
            .toFixed(2),
        );

        const totalRaw = eventShifts.reduce(
          (sum, es) => sum + this.calculateHours(es.start, es.end), 0,
        );

        hoursToday = Math.max(0, totalRaw - lunchDeducted);
        shiftStart = this.formatToChicago(dateStr, eventShifts[0].start);
        shiftEnd = this.formatToChicago(dateStr, eventShifts[eventShifts.length - 1].end);
        // Si no se descontó nada, tampoco se muestra el lunch en el PDF.
        lunchStart = lunchDeducted > 0 ? dayLunchStart : null;
        lunchEnd = lunchDeducted > 0 ? dayLunchEnd : null;
        source = 'Event';
        strict = null;
        fallbackOutageEnd = this.latestEndTime(
          eventShifts.map((es) => this.formatToChicago(dateStr, es.end)),
        );

        dayShifts = eventShifts.map((es) => {
          const rawH = this.calculateHours(es.start, es.end);
          const lunchH = this.lunchHoursForShift(
            this.formatToChicago(dateStr, es.start),
            this.formatToChicago(dateStr, es.end),
            !!es.includes_lunch,
            dayLunchStart,
            dayLunchEnd,
          );
          return {
            customer: es.customer ?? null,
            hours: Number(Math.max(0, rawH - lunchH).toFixed(2)),
          };
        });
      } else {
        const fixedShifts = (schedule.fixed ?? []).filter(
          (f) =>
            f.weekdays.includes(dayOfWeek) &&
            f.register === 'Work Shift' &&
            this.isFixedRuleActiveOn(f, dateStr),
        );
        if (fixedShifts.length > 0) {
          lunchDeducted = Number(
            fixedShifts
              .reduce(
                (sum, fs) =>
                  sum +
                  this.lunchHoursForShift(
                    fs.start,
                    fs.end,
                    !!fs.includes_lunch,
                    dayLunchStart,
                    dayLunchEnd,
                  ),
                0,
              )
              .toFixed(2),
          );

          const totalRaw = fixedShifts.reduce(
            (sum, fs) => sum + this.calculateTimeDiff(fs.start, fs.end), 0,
          );

          hoursToday = Math.max(0, totalRaw - lunchDeducted);
          shiftStart = fixedShifts[0].start;
          shiftEnd = fixedShifts[fixedShifts.length - 1].end;
          // Si no se descontó nada, tampoco se muestra el lunch en el PDF.
          lunchStart = lunchDeducted > 0 ? dayLunchStart : null;
          lunchEnd = lunchDeducted > 0 ? dayLunchEnd : null;
          source = 'Fixed';
          strict = fixedShifts[0].strict ?? null;
          fallbackOutageEnd = this.latestEndTime(fixedShifts.map((fs) => fs.end));

          dayShifts = fixedShifts.map((fs) => {
            const rawH = this.calculateTimeDiff(fs.start, fs.end);
            const lunchH = this.lunchHoursForShift(
              fs.start,
              fs.end,
              !!fs.includes_lunch,
              dayLunchStart,
              dayLunchEnd,
            );
            return {
              customer: fs.customer ?? null,
              hours: Number(Math.max(0, rawH - lunchH).toFixed(2)),
            };
          });
        }
      }

      // Outage: duración = end - start (end propio, o fallback del último Work Shift del
      // día si vino abierto). Si no hay Work Shift ese día Y el Outage tampoco tiene su
      // propio end, no es resoluble → 0h para ese evento puntual. Cada evento resoluble
      // además se registra en outageDetails (para el box de detalle del PDF).
      for (const ev of dayOutages) {
        const s = this.formatToChicago(dateStr, ev.start);
        const e = ev.end ? this.formatToChicago(dateStr, ev.end) : fallbackOutageEnd;
        if (!s || !e) continue;
        const mS = this.timeToMinutes(s);
        const mE = this.timeToMinutes(e);
        if (mS === null || mE === null || mE <= mS) continue;
        const h = Number(((mE - mS) / 60).toFixed(2));
        outageHours += h;
        outageDetails.push({ date: dateStr, start: s, end: e, total_hours: h, reason: ev.reason ?? null });
      }
      outageHours = Number(outageHours.toFixed(2));

      if (source !== '' || outageHours > 0) {
        if (source !== '') {
          totalHours += hoursToday;
          daysWorked++;
        }

        (dailyDetails as any[]).push({
          date: dateStr,
          start: shiftStart,
          end: shiftEnd,
          source,
          strict,
          lunch_start: lunchStart,
          lunch_end: lunchEnd,
          lunch_hours: Number(lunchDeducted.toFixed(2)),
          outage_hours: outageHours,
          total_hours: Number(hoursToday.toFixed(2)),
          shifts: dayShifts,
        });
      }
    }

    return {
      total_authorized_hours: Number(totalHours.toFixed(2)),
      days_worked_count: daysWorked,
      daily_details: dailyDetails,
      outage_details: outageDetails,
    };
  }

  // Parsea un Timestamp (Eventos) o un Time string puro (Fixed) a hora de Chicago 24h
  private formatToChicago(
    dateStr: string,
    timeValue: string | null | undefined,
  ): string {
    if (!timeValue) return '';

    let dateObj = new Date(timeValue);

    if (isNaN(dateObj.getTime())) {
      dateObj = new Date(`${dateStr}T${timeValue}Z`);
    }

    return dateObj.toLocaleTimeString('en-GB', {
      timeZone: 'America/Chicago',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  private calculateTimeDiff(startTime: string, endTime: string): number {
    const s = new Date(`1970-01-01T${startTime}Z`);
    const e = new Date(`1970-01-01T${endTime}Z`);
    return (e.getTime() - s.getTime()) / (1000 * 60 * 60);
  }

  /*  async generatePayrollPdf(
     work_schedule: WorkSchedule,
     start_date: string,
     end_date: string,
   ): Promise<Buffer> {
     const data = await this.getPayrollData(work_schedule, start_date, end_date);
 
     const browser = await puppeteer.launch({
       headless: true,
       args: ['--no-sandbox', '--disable-setuid-sandbox'],
     });
 
     try {
       const page = await browser.newPage();
 
       // DESACTIVAR TIMEOUTS POR DEFECTO PARA EVITAR EL ERROR DE 30000ms
       page.setDefaultNavigationTimeout(0);
       page.setDefaultTimeout(0);
 
       const mergedPdf = await PDFDocument.create();
 
       for (const emp of data) {
         // Obtenemos el HTML de UNO SOLO usando la nueva función
         const html = buildSingleEmployeeHtml(emp, work_schedule, start_date, end_date);
 
         // Esperamos a que el DOM cargue, sin limite de tiempo
         await page.setContent(html, { waitUntil: 'load', timeout: 0 });
 
         // Calculamos cuánto midió exactamente ese HTML
         const contentHeight = await page.evaluate(() => {
           const container = document.getElementById('report-container');
           return container ? container.offsetHeight : document.body.scrollHeight;
         });
 
         const finalHeight = contentHeight + 40; // 40px de margen inferior
 
         // Generamos el PDF individual a la medida exacta
         const pdfBuffer = await page.pdf({
           width: '800px',
           height: `${finalHeight}px`,
           printBackground: true,
           margin: { top: '0', bottom: '0', left: '0', right: '0' },
           timeout: 0
         });
 
         // Hacemos Merge a nuestro documento maestro
         const tempPdf = await PDFDocument.load(pdfBuffer);
         const [copiedPage] = await mergedPdf.copyPages(tempPdf, [0]);
         mergedPdf.addPage(copiedPage);
       }
 
       const finalPdfBytes = await mergedPdf.save();
       return Buffer.from(finalPdfBytes);
 
     } finally {
       await browser.close();
     }
   } */

  async generatePayrollSummaryPdf(
    start_date: string,
    end_date: string,
    employees: string[],
    tcwDisplayName?: string,
    ratesToken?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    // Determinamos el work_schedule del primer empleado encontrado
    const empRecord = await this.employeeRepository.findOne({
      where: { employee_number: employees[0] },
      select: { work_schedule: true },
    });
    const work_schedule = (empRecord?.work_schedule as any) ?? 'fixed';

    const data = await this.getPayrollSummary(work_schedule, start_date, end_date, employees, ratesToken);

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(0);
      page.setDefaultTimeout(0);

      const emp = data[0];
      if (tcwDisplayName) (emp as any).tcw_display_name = tcwDisplayName;
      const html = buildSummaryEmployeeHtml(emp);

      await page.setContent(html, { waitUntil: 'load', timeout: 0 });

      const contentHeight = await page.evaluate(() => {
        const container = document.getElementById('report-container');
        return container ? container.offsetHeight : document.body.scrollHeight;
      });

      const finalHeight = Math.max(contentHeight + 36, 900);

      const pdfBuffer = await page.pdf({
        width: '800px',
        height: `${finalHeight}px`,
        printBackground: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
        timeout: 0,
      });

      const safeStr = (v: string) =>
        String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9-_]/g, '_');
      const name = tcwDisplayName
        ? safeStr(tcwDisplayName)
        : safeStr(`${emp.last_name ?? ''}_${emp.name ?? ''}`);
      const filename = `PayrollSummary_${name}_${start_date}_${end_date}.pdf`;

      return { buffer: Buffer.from(pdfBuffer), filename };
    } finally {
      await browser.close();
    }
  }

  /**
   * Pide a nova-one-backend los rates YA desencriptados de un lote de
   * employee_number (endpoint `/employees/rates-batch`, protegido con
   * X-Rates-Token). El DEK vive únicamente en el proceso de
   * nova-one-backend — acá nunca se intenta desencriptar nada directamente.
   *
   * Sin `ratesToken` (usuario sin payroll_total o sin sesión de Rates
   * desbloqueada), o si nova-one-backend rechaza el token / no responde,
   * devuelve `{}` y el caller debe tratar los rates como no disponibles
   * (null) en vez de usar el valor crudo de la columna local, que hoy es
   * texto cifrado, no un número.
   */
  private async fetchDecryptedRates(
    employeeNumbers: string[],
    ratesToken?: string,
  ): Promise<Record<string, Record<string, number | null>>> {
    if (!ratesToken || !employeeNumbers.length) return {};

    const nova = (process.env.NOVA_ONE_API ?? '').trim().replace(/\/+$/, '');
    if (!nova) {
      console.error('NOVA_ONE_API no está configurado — no se pueden obtener los rates desencriptados.');
      return {};
    }

    try {
      const { data } = await axios.post(
        `${nova}/employees/rates-batch`,
        { employee_numbers: employeeNumbers },
        { headers: { 'X-Rates-Token': ratesToken }, timeout: 10000 },
      );
      return data?.rates ?? {};
    } catch (e) {
      // No tumbamos todo el payroll summary si nova-one-backend rechaza el
      // token (401, expiró) o no responde — el caller ya sabe tratar el
      // resultado vacío como "rates no disponibles".
      console.error('No se pudieron obtener los rates desencriptados de nova-one-backend:', e?.message ?? e);
      return {};
    }
  }

  /**
   * Trae, para un lote de employees y UN rate_field puntual, los tramos de
   * employee_rate_history (rate ya desencriptado) que solapan [start_date,
   * end_date] — a diferencia de fetchDecryptedRates() (un solo valor
   * "actual", leído de la columna plana employees.<field>, desactualizada
   * desde que existe este historial), acá vienen TODOS los tramos que
   * aplican al rango filtrado, para prorratear el pago cuando el rate
   * cambió a mitad de un período de payroll.
   *
   * Sin ratesToken, o si nova-one-backend rechaza/no responde, devuelve {}
   * — el caller debe tratar cada día sin tramo como "sin rate configurado"
   * ($0 + advertencia visible), nunca inventar un monto.
   */
  private async fetchRateHistoryPeriods(
    employeeNumbers: string[],
    rateField: string,
    startDate: string,
    endDate: string,
    ratesToken?: string,
  ): Promise<Record<string, { rate: number; start_date: string; end_date: string | null }[]>> {
    // SIN fallback silencioso: si esto falla, el payroll se paga sobre datos
    // incompletos ($0 en días con rate real configurado) sin que nadie se
    // entere — antes se tragaba cualquier error (token vencido, timeout,
    // NOVA_ONE_API mal configurado) y devolvía {} como si simplemente no
    // hubiera rate. Ahora se propaga el error real para que el caller (PDF/
    // records/summary) falle explícitamente en vez de generar un reporte
    // con montos incorrectos.
    if (!employeeNumbers.length) return {};

    if (!ratesToken) {
      throw new BadRequestException(
        'No hay una sesión de Rates activa (X-Rates-Token faltante) — no se pueden calcular los tramos de rate_office_staff.',
      );
    }

    const nova = (process.env.NOVA_ONE_API ?? '').trim().replace(/\/+$/, '');
    if (!nova) {
      throw new InternalServerErrorException(
        'NOVA_ONE_API no está configurado — no se pueden obtener los tramos de rate history.',
      );
    }

    try {
      const { data } = await axios.post(
        `${nova}/employees/rate-history-batch`,
        {
          employee_numbers: employeeNumbers,
          rate_field: rateField,
          start_date: startDate,
          end_date: endDate,
        },
        { headers: { 'X-Rates-Token': ratesToken }, timeout: 10000 },
      );
      return data?.periods ?? {};
    } catch (e: any) {
      // Reenviamos el status real (401/403 → UnauthorizedException) en vez de
      // dejar que se propague el error crudo de axios: sin esto, NestJS lo
      // envuelve como 500 genérico y el frontend nunca detecta que fue el
      // token de Rates el que venció — no puede reabrir el diálogo de
      // passphrase (reopenRatesUnlock) porque no ve el 401.
      const status = e?.response?.status;
      const message = e?.response?.data?.error
        || e?.message
        || 'Error al obtener los tramos de rate history de nova-one-backend';
      if (status === 401 || status === 403) {
        throw new UnauthorizedException(message);
      }
      throw new InternalServerErrorException(message);
    }
  }

  async hasTimesheetDataForRange(start_date: string, end_date: string): Promise<boolean> {
    const count = await this.timesheetRepository
      .createQueryBuilder('t')
      .where('t.day_date >= :start_date::date', { start_date })
      .andWhere('t.day_date <= :end_date::date', { end_date })
      .andWhere('t.hours > 0')
      .getCount();

    return count > 0;
  }

  async getPayrollSummary(
    work_schedule: WorkSchedule | undefined,
    start_date: string,
    end_date: string,
    employeeFilter?: string[],
    ratesToken?: string,
  ) {
    const round = (v: number | null | undefined) =>
      Number(Number(v ?? 0).toFixed(2));

    // 1. Empleados activos (opcionalmente filtrados por work_schedule)
    const whereClause: any = { status: 'Active' };
    if (work_schedule) whereClause.work_schedule = work_schedule;
    if (employeeFilter?.length) {
      whereClause.employee_number = In(employeeFilter);
    }

    const employees = await this.employeeRepository.find({
      where: whereClause,
      select: {
        employee_number: true,
        name: true,
        last_name: true,
        work_schedule: true,
        type_of_income: true,
        pay_frequency: true,
        type_of_schedule: true,
        payment_method: true,
        // assignment_rate, btw_rate, class_c_rate, cr_rate, ss_rate,
        // corporate_rate, mechanics_rate, rate_office_staff YA NO se leen de
        // acá: esta misma tabla `employees` está encriptada por
        // nova-one-backend (envelope encryption, ver crypto_fields.py) —
        // esta columna hoy contiene el valor cifrado en base64, no un float.
        // Se piden ya desencriptados a nova-one-backend más abajo.
        office_maintenance: true,
      },
    });

    if (!employees.length) return [];

    const employeeNumbers = employees.map((e) => e.employee_number);

    // Rates ya desencriptados, pedidos a nova-one-backend (dueño del DEK).
    // Sin un X-Rates-Token vigente (el usuario no tiene payroll_total o no
    // desbloqueó Rates), quedan explícitamente en null — nunca se calcula
    // un monto a partir del texto cifrado.
    //
    // rate_office_staff YA NO se trae acá: la columna plana
    // employees.rate_office_staff quedó desactualizada desde que existe
    // employee_rate_history (nadie la escribe desde entonces — ver
    // employees_repository.py). Usarla pagaría con un rate viejo a
    // cualquier empleado a quien se le haya actualizado el rate desde
    // Rates.vue. En su lugar se resuelve por tramo real más abajo
    // (officeRatePeriods, vía fetchRateHistoryPeriods).
    const RATE_KEYS = [
      'assignment_rate', 'btw_rate', 'class_c_rate', 'cr_rate', 'ss_rate',
      'corporate_rate', 'mechanics_rate',
    ] as const;
    const [decryptedRates, officeRatePeriods] = await Promise.all([
      this.fetchDecryptedRates(employeeNumbers, ratesToken),
      this.fetchRateHistoryPeriods(employeeNumbers, 'rate_office_staff', start_date, end_date, ratesToken),
    ]);
    for (const emp of employees) {
      const rates = decryptedRates[emp.employee_number];
      for (const key of RATE_KEYS) {
        (emp as any)[key] = rates ? rates[key] ?? null : null;
      }
    }

    // 3. Resto de datos necesarios para los totales
    const empList = employees.map((e) => ({
      employee_number: e.employee_number,
      name: e.name,
      last_name: e.last_name,
    }));

    const [
      advancedByEmployee,
      tcwDaily,
      holidaysInRange,
      compensationMap,
      ratesMap,
      commissionsMap,
      arDaily,
      voutScheduleDaily,
    ] = await Promise.all([
      this.fetchAdvancedRequests(start_date, end_date),
      this.fetchTcwDailyData(empList, start_date, end_date),
      this.fetchHolidaysInRange(start_date, end_date),
      this.fetchCompensations(employeeNumbers, start_date, end_date),
      this.fetchRatesByDateRange(start_date, end_date),
      this.fetchCommissions(employeeNumbers, start_date, end_date),
      this.fetchActivityReportDailyData(empList, start_date, end_date).catch(() => ({
        merged_by_employee: {}, one_by_employee: {}, vout_by_employee: {}, totals_one: {}, totals_vout: {},
      })),
      this.fetchVoutScheduleDailyData(empList, start_date, end_date).catch(() => ({ by_employee: {} })),
    ]);

    const holidaysNormalized = holidaysInRange.map((h) => ({
      id: h.id,
      name: h.name,
      date: h.date,
      authorized_hours: h.authorized_hours,
      is_mandatory: h.is_mandatory,
      is_paid_holiday: h.is_paid_holiday,
    }));

    const masterSchedules = await this.scheduleRepo.find({
      where: { employee_number: In(employeeNumbers) },
      relations: ['fixed', 'events'],
    });
    const scheduleMap = new Map(
      masterSchedules.map((s) => [s.employee_number, s]),
    );

    // Extra Hours: período por COALESCE(effective_date, date) (ver nota en el otro query).
    const events = await this.scheduleEventRepository.find({
      where: [
        {
          date: Between(start_date, end_date),
          register: In([RegisterEnum.TIME_OFF_REQUEST, RegisterEnum.HOLIDAY_WORK]),
          schedule: { employee_number: In(employeeNumbers) },
        },
        {
          date: Between(start_date, end_date),
          effective_date: IsNull(),
          register: RegisterEnum.EXTRA_HOURS,
          schedule: { employee_number: In(employeeNumbers) },
        },
        {
          effective_date: Between(start_date, end_date),
          register: RegisterEnum.EXTRA_HOURS,
          schedule: { employee_number: In(employeeNumbers) },
        },
      ],
      relations: ['schedule'],
    });

    const eventsByEmployee: Record<string, {
      timeOffHours: number; extraHours: number;
      timeOffCount: number; extraHoursCount: number;
      timeOffDetails: Array<{ date: string; start: string; end: string; total_hours: number; will_make_up_hours: boolean; deducted_hours: number }>;
      extraHoursDetails: Array<{ date: string; start: string; end: string; total_hours: number; effective_date: string | null; from_other_period: boolean }>;
      // Horas reales de eventos "Holiday Work" (guardia de holiday — ver
      // AddHolidayWorkToRegisterEnum) por fecha. A diferencia de timeOffHours/
      // extraHours (totales del período) esto vive por día: son las horas que
      // reemplazan tanto al Work Shift normal como al override plano del
      // Holiday para esa fecha puntual — ver holidayWorkHoursByDate más abajo.
      holidayWorkHoursByDate: Record<string, number>;
    }> = {};

    for (const ev of events) {
      const n = ev.schedule.employee_number;
      if (!eventsByEmployee[n]) {
        eventsByEmployee[n] = {
          timeOffHours: 0, extraHours: 0,
          timeOffCount: 0, extraHoursCount: 0,
          timeOffDetails: [], extraHoursDetails: [],
          holidayWorkHoursByDate: {},
        };
      }
      if (!ev.start || !ev.end) continue;
      const h = this.calculateHours(ev.start, ev.end);
      const fStart = this.formatToChicago(ev.date, ev.start);
      const fEnd   = this.formatToChicago(ev.date, ev.end);
      if (ev.register === RegisterEnum.TIME_OFF_REQUEST) {
        const willMakeUp = ev.will_make_up_hours === true;
        const rawHours = Math.min(h, 8);
        const applied = willMakeUp ? 0 : rawHours;
        eventsByEmployee[n].timeOffCount += 1;
        if (!willMakeUp) eventsByEmployee[n].timeOffHours += applied;
        eventsByEmployee[n].timeOffDetails.push({
          date: ev.date, start: fStart, end: fEnd,
          total_hours: Number(rawHours.toFixed(2)),
          will_make_up_hours: willMakeUp,
          deducted_hours: Number(applied.toFixed(2)),
        });
      } else if (ev.register === RegisterEnum.HOLIDAY_WORK) {
        // Empleado que SÍ trabajó el holiday (guardia): sus horas reales mandan
        // sobre el override plano del Holiday y sobre "sin schedule ese día" —
        // ver holidayWorkHoursByDate más abajo (mainAuthorizedHoursByDate, Pase 2,
        // y holidaysForFallback). Si hay más de un evento Holiday Work el mismo
        // día (raro), se suman. Descuenta Lunch igual que Work Shift (mismo flag
        // includes_lunch, ver ScheduleEventDialog.vue) — confirmado con Javier
        // 2026-09-02.
        const holidayWorkSchedule = scheduleMap.get(n);
        const { start: hwLunchStart, end: hwLunchEnd } = this.resolveDayLunchWindow(
          holidayWorkSchedule,
          ev.date,
          this.isoDayOfWeek(ev.date),
        );
        const hwLunchDeducted = this.lunchHoursForShift(
          fStart, fEnd, !!ev.includes_lunch, hwLunchStart, hwLunchEnd,
        );
        const hwNetHours = Math.max(0, h - hwLunchDeducted);
        eventsByEmployee[n].holidayWorkHoursByDate[ev.date] =
          Number(((eventsByEmployee[n].holidayWorkHoursByDate[ev.date] ?? 0) + hwNetHours).toFixed(2));
      } else {
        const appliedExtra = h > 8 ? h - 1 : h;
        eventsByEmployee[n].extraHours += appliedExtra;
        eventsByEmployee[n].extraHoursCount += 1;
        eventsByEmployee[n].extraHoursDetails.push({
          date: ev.date, start: fStart, end: fEnd, total_hours: Number(appliedExtra.toFixed(2)),
          effective_date: ev.effective_date ?? null,
          from_other_period: ev.date < start_date || ev.date > end_date,
        });
      }
    }

    return employees.map((emp) => {
      const employeeNumber = emp.employee_number;

      // rate_office_staff puede ser un total de PERÍODO (Fixed, Fixed with
      // variations, Monthly — hay que repartirlo entre las horas reales del
      // rango seleccionado, ver internalRate más abajo) o puede ser YA un
      // $/hora (Hourly, Hourly with varations) — en ese caso dividirlo entre
      // correctedTotalAuthorizedHours lo destroza (ej. $10/hr repartido
      // entre ~160 hrs de un mes = $0.0625/hr). type_of_income decide cuál
      // de los dos casos aplica; ver itemRate en RatesEditDialog.vue para
      // los 5 valores posibles.
      const isHourlyIncome = /^hourly/i.test(String(emp.type_of_income || '').trim());
      const master = scheduleMap.get(employeeNumber);
      const metrics = this.calculateMasterMetrics(master, start_date, end_date);
      const rawRates = ratesMap.get(employeeNumber) || [];

      // OJO: metrics.total_authorized_hours (calculateMasterMetrics) es un total
      // CRUDO de Work Shift — no sabe nada de Holidays. Usarlo como denominador
      // de internalRate desincroniza el $/hr: el numerador (horas realmente
      // pagadas por día) SÍ queda ajustado por el override de Holiday más abajo,
      // pero el denominador se quedaría con el total viejo (ej. 152 en vez de
      // 148 si un holiday bajó un día de 8 a 4 hrs), inflando/desinflando el
      // rate/hr de TODO el período. Por eso se recalcula el total corregido
      // (correctedTotalAuthorizedHours, más abajo) ANTES de convertir ningún
      // rate de período a $/hora, y se usa como único denominador en todo este
      // método (schedule days, Time Off, Extra Hours, Outage, Holidays in Range).

      // Tramos reales de rate_office_staff (employee_rate_history, ya
      // desencriptados por nova-one-backend) que solapan el rango filtrado.
      // Puede haber 0, 1 o varios tramos si el rate cambió a mitad del
      // período de payroll que se está calculando.
      const officePeriods = (officeRatePeriods[employeeNumber] ?? [])
        .slice()
        .sort((a, b) => (a.start_date > b.start_date ? 1 : -1));

      const findOfficePeriod = (date: string) =>
        officePeriods.find((p) => date >= p.start_date && (p.end_date === null || date <= p.end_date));

      // true = el día cae dentro de un tramo con rate configurado.
      // false = hueco en el historial (nadie cargó un rate para esa fecha)
      // -> se paga $0 y se marca como advertencia; nunca se inventa un
      // rate de reemplazo ni se cae a un valor "actual" desactualizado.
      const hasRateForDay = (date: string): boolean => findOfficePeriod(date) !== undefined;

      // Tramo completo (fechas + rate) aplicado a un día puntual, o null si
      // no hay ninguno — para que time_off/extra_hours/outage/schedule_details
      // puedan mostrar EXACTAMENTE qué rate se usó, no solo un $/hora derivado.
      const periodInfoForDay = (date: string) => {
        const p = findOfficePeriod(date);
        return p ? { start_date: p.start_date, end_date: p.end_date, rate: p.rate } : null;
      };

      // Build schedule_details con cálculo correcto por día (igual que getPayrollData)
      const enrichedDetails = this.enrichScheduleDetailsWithRate(
        metrics.daily_details || [],
        rawRates,
      );
      const detailsWithHolidays = this.markScheduleDetailsAsHoliday(
        enrichedDetails,
        holidaysNormalized,
      );

      // Rate por día resuelto contra el tramo real de employee_rate_history
      // que cubre esa fecha. Sin tramo que la cubra -> 0 (ver hasRateForDay
      // para distinguir esto de "el rate configurado es $0").
      const getRateForDay = (date: string): number => findOfficePeriod(date)?.rate ?? 0;

      // Holiday CON Work Shift ese día: las horas configuradas en el Holiday mandan
      // sobre las horas reales del Work Shift (no se suman, se reemplazan) — esto
      // aplica si el Holiday es is_mandatory (empleado obligado a trabajarlo, hasta
      // ese tope de horas) O is_paid_holiday (se paga aunque nadie esté obligado a
      // trabajarlo, ej. Labor Day — confirmado con Javier 2026-09-03, ver memoria
      // holidays-mandatory-field). Si ninguno de los dos aplica, gana el Work Shift
      // real (o "sin schedule" si no tenía) — el Holiday queda como informativo.
      // Sin authorized_hours configurado en el holiday (campo nullable), se
      // mantiene el comportamiento anterior — horas del Work Shift. Esto no toca
      // Time Off/Extra Hours/Outage: son deducciones independientes a nivel de
      // período, siguen aplicando igual sobre el resultado.
      const holidayHoursByDate = new Map(
        holidaysNormalized
          .filter((h) => (h.is_mandatory || h.is_paid_holiday) && h.authorized_hours !== null && h.authorized_hours !== undefined)
          .map((h) => [h.date, Number(h.authorized_hours)]),
      );

      // Mismo filtro que holidayHoursByDate arriba (mismo patrón: new Map(arr.map(...))
      // sin generics explícitos, igual que el resto de este método) — guarda
      // is_mandatory por fecha para saber CUÁL de los dos motivos aplicó
      // (holiday_pay_source, usado por el PDF/Daily Log). is_mandatory gana el
      // label si ambos flags están en true (combinación no diseñada
      // explícitamente, pero no debe romper nada), por ser la condición más
      // específica de las dos.
      const holidayIsMandatoryByDate = new Map(
        holidaysNormalized
          .filter((h) => (h.is_mandatory || h.is_paid_holiday) && h.authorized_hours !== null && h.authorized_hours !== undefined)
          .map((h) => [h.date, h.is_mandatory]),
      );

      // Holiday Work: horas reales de guardia de ESTE empleado, por fecha (ver
      // eventsByEmployee más arriba). Tienen prioridad sobre holidayHoursByDate
      // (mandatory/paid_holiday) y sobre el Work Shift normal: si trabajó el
      // holiday, se pagan esas horas puntuales, sea cual sea el tratamiento del
      // holiday.
      const holidayWorkHoursByDate = new Map(
        Object.entries(eventsByEmployee[employeeNumber]?.holidayWorkHoursByDate ?? {}),
      );

      // Paid Holiday (is_paid_holiday, NO mandatory) CON schedule ese día: se paga
      // lo del schedule hasta el tope de authorized_hours del holiday (típicamente
      // 8h) — quien tiene 3h o 5h agendadas cobra 3h o 5h, no las 8h completas
      // (confirmado con Javier 2026-10-09). Sin schedule (0h / Off / sin Work
      // Shift) se mantiene authorized_hours completo. Mandatory no cambia.
      const resolveHolidayOverrideHours = (date: string, scheduledHours: number | null | undefined) => {
        const base = holidayHoursByDate.get(date);
        if (base === undefined) return undefined;
        if (holidayIsMandatoryByDate.get(date)) return base;
        const sched = Number(scheduledHours ?? 0);
        return sched > 0 ? Math.min(base, sched) : base;
      };

      // PASE 1 — horas autorizadas por día (Work Shift o el override del
      // Holiday), sin calcular internalRate todavía. buildHolidayFallbackScheduleDetails
      // solo necesita las fechas ya cubiertas (detailsWithHolidays) para filtrar
      // holidays sin schedule ese día, así que se puede construir acá, antes de
      // saber el total corregido.
      //
      // holidaysForFallback: mismo criterio que holidayHoursByDate/holidayWorkHoursByDate
      // arriba — un holiday SIN schedule ese día solo genera fila si (a) el empleado
      // trabajó ese holiday (Holiday Work: sus horas reales reemplazan
      // authorized_hours), (b) el holiday es is_mandatory (empleado obligado a
      // trabajarlo, paga authorized_hours aunque no haya trabajado), o (c) el
      // holiday es is_paid_holiday (nadie obligado a trabajarlo, pero se paga por
      // ley/política — ej. Labor Day, confirmado con Javier 2026-09-03). Ninguno
      // de los tres = no se genera fila, que es "el work schedule normal" (sin
      // schedule ese día = 0h, igual que cualquier otro día no-holiday sin Work
      // Shift).
      const holidaysForFallback = holidaysNormalized
        .map((h) => {
          const workHours = holidayWorkHoursByDate.get(h.date);
          return workHours !== undefined ? { ...h, authorized_hours: workHours } : h;
        })
        .filter((h) => holidayWorkHoursByDate.has(h.date) || h.is_mandatory || h.is_paid_holiday);

      const holidayFallback = this.buildHolidayFallbackScheduleDetails({
        holidays: holidaysForFallback,
        existingScheduleDetails: detailsWithHolidays as any,
        baseScheduleDetailsForRate: metrics.daily_details || [],
        rates: rawRates,
      });

      const mainAuthorizedHoursByDate = new Map(
        detailsWithHolidays.map((day: any) => {
          const holidayWorkHours = day.is_holiday ? holidayWorkHoursByDate.get(day.date) : undefined;
          const holidayOverrideHours = (day.is_holiday && holidayWorkHours === undefined)
            ? resolveHolidayOverrideHours(day.date, day.total_hours)
            : undefined;
          return [day.date, round(holidayWorkHours ?? holidayOverrideHours ?? (day.total_hours ?? 0))];
        }),
      );

      const correctedTotalAuthorizedHours = round(
        Array.from(mainAuthorizedHoursByDate.values()).reduce((s, h) => s + h, 0) +
        (holidayFallback as any[]).reduce((s, d) => s + round(d.total_hours ?? 0), 0),
      );

      // PASE 2 — internalRate/day_payable_amount ya con el total corregido.
      let scheduleDetails = detailsWithHolidays.map((day) => {
        const d: any = day;
        // Holiday Work (horas reales trabajadas) > override mandatory/paid_holiday
        // del Holiday > Work Shift/hours normales — ver PASE 1 arriba para el
        // mismo criterio.
        const holidayOverrideHours  =
          !d.is_holiday ? undefined :
          holidayWorkHoursByDate.has(d.date) ? holidayWorkHoursByDate.get(d.date) :
          resolveHolidayOverrideHours(d.date, d.total_hours);
        // Mismo criterio que holidayOverrideHours arriba, para que el PDF (Daily
        // Log) sepa CUÁL de los tres tratamientos aplicó y no pinte como "Holiday"
        // un día que en realidad se pagó con el Work Shift normal (holiday sin
        // is_mandatory ni is_paid_holiday, y sin Holiday Work ese día).
        const holidayPaySource: 'holiday_work' | 'mandatory' | 'paid_holiday' | null =
          !d.is_holiday ? null :
          holidayWorkHoursByDate.has(d.date) ? 'holiday_work' :
          !holidayHoursByDate.has(d.date) ? null :
          holidayIsMandatoryByDate.get(d.date) ? 'mandatory' : 'paid_holiday';
        const authorizedHours       = mainAuthorizedHoursByDate.get(d.date)!;
        const authorizedLunchHours  = round(d.lunch_hours ?? 0);
        const authorizedOutageHours = round(d.outage_hours ?? 0);

        const internalRate = isHourlyIncome
          ? getRateForDay(d.date)
          : (correctedTotalAuthorizedHours > 0 ? getRateForDay(d.date) / correctedTotalAuthorizedHours : 0);

        const payableHours = authorizedHours;

        const allShifts = (d.shifts ?? []) as Array<{ customer: string | null; hours: number }>;
        const novaShifts = allShifts.filter(s => !String(s.customer || '').toLowerCase().includes('vout'));

        // VOUT shifts come from the VOUT API schedule (not the NOVA master schedule)
        const voutScheduleDayData = (voutScheduleDaily.by_employee as any)?.[employeeNumber]?.[d.date];
        const voutDayHours = round(Number(voutScheduleDayData?.shift_hours ?? 0));
        const voutShifts: Array<{ customer: string | null; hours: number }> =
          voutDayHours > 0 ? [{ customer: 'vout', hours: voutDayHours }] : [];

        // Holiday CON horas configuradas: el Daily Log del PDF tampoco debe mostrar
        // las horas crudas del Work Shift (Nova/Vout Sched.) — deben reflejar el
        // holiday, igual que ya hace payroll_day.authorized_hours/payable_hours.
        // holiday.authorized_hours es UN solo número, sin split por compañía: si el
        // día tenía shift de un solo lado, se le pone el total ahí; si tenía de los
        // dos a la vez (raro), se deja todo del lado Nova para no inventar un
        // reparto arbitrario entre las dos compañías.
        let displayNovaShifts = novaShifts;
        let displayVoutShifts = voutShifts;
        if (holidayOverrideHours != null) {
          const hadVoutOnly = novaShifts.length === 0 && voutShifts.length > 0;
          displayNovaShifts = hadVoutOnly ? [] : [{ customer: null, hours: Number(holidayOverrideHours) }];
          displayVoutShifts = hadVoutOnly ? [{ customer: 'vout', hours: Number(holidayOverrideHours) }] : [];
        }

        const tcwDayData = (tcwDaily.by_employee as any)?.[employeeNumber]?.[d.date];
        const arNovaDayData = (arDaily.one_by_employee as any)?.[employeeNumber]?.[d.date];
        const arVoutDayData = (arDaily.vout_by_employee as any)?.[employeeNumber]?.[d.date];

        return {
          date: d.date,
          is_holiday: d.is_holiday ?? false,
          holiday_name: d.holiday_name ?? null,
          holiday_pay_source: holidayPaySource,
          has_rate: hasRateForDay(d.date),
          rate_period: periodInfoForDay(d.date),
          nova_shifts: displayNovaShifts,
          vout_shifts: displayVoutShifts,
          tcw_hours: round(Number(tcwDayData?.worked_hours ?? 0)),
          ar_nova_hours: round(Number(arNovaDayData?.worked_hours ?? 0)),
          ar_vout_hours: round(Number(arVoutDayData?.worked_hours ?? 0)),
          payroll_day: {
            authorized_hours: authorizedHours,
            authorized_lunch_hours: authorizedLunchHours,
            authorized_outage_hours: authorizedOutageHours,
            outage_day_amount: round(-(authorizedOutageHours * internalRate)),
            payable_hours: payableHours,
            // Sin redondear por día (6 decimales): redondear cada día a centavos y luego
            // sumar acumulaba error (21 días × $61.90 = $1299.90 en vez de $1300.00).
            // El redondeo a centavos se hace UNA vez, sobre la suma (daysAmount).
            day_payable_amount: Math.round(payableHours * internalRate * 1e6) / 1e6,
          },
        };
      });

      // holidayFallback days también necesitan day_payable_amount (holidayFallback
      // ya se construyó arriba, en el Pase 1, para calcular correctedTotalAuthorizedHours)
      const holidayFallbackMapped = (holidayFallback as any[]).map((d) => {
        const internalRate = isHourlyIncome
          ? getRateForDay(d.date)
          : (correctedTotalAuthorizedHours > 0 ? getRateForDay(d.date) / correctedTotalAuthorizedHours : 0);
        const authorizedHours = round(d.total_hours ?? 0);
        // holidaysForFallback (Pase 1) ya garantiza que todo lo que llega aca es
        // Holiday Work, mandatory o paid_holiday (o combinaciones, priorizando
        // Holiday Work y luego mandatory) - ver filtro mas arriba.
        const holidayPaySource: 'holiday_work' | 'mandatory' | 'paid_holiday' =
          holidayWorkHoursByDate.has(d.date) ? 'holiday_work' :
          holidayIsMandatoryByDate.get(d.date) === false ? 'paid_holiday' : 'mandatory';
        return {
          date: d.date,
          is_holiday: true,
          holiday_name: d.holiday_name ?? null,
          holiday_pay_source: holidayPaySource,
          has_rate: hasRateForDay(d.date),
          rate_period: periodInfoForDay(d.date),
          nova_shifts: [] as Array<{ customer: string | null; hours: number }>,
          vout_shifts: [] as Array<{ customer: string | null; hours: number }>,
          tcw_hours: 0,
          ar_nova_hours: 0,
          ar_vout_hours: 0,
          payroll_day: {
            authorized_hours: authorizedHours,
            authorized_lunch_hours: round(d.lunch_hours ?? 0),
            authorized_outage_hours: round(d.outage_hours ?? 0),
            outage_day_amount: round(-((d.outage_hours ?? 0) * internalRate)),
            payable_hours: authorizedHours,
            day_payable_amount: Math.round(authorizedHours * internalRate * 1e6) / 1e6,
          },
        };
      });

      scheduleDetails = [...scheduleDetails, ...holidayFallbackMapped].sort(
        (a, b) => a.date.localeCompare(b.date),
      );

      // authorized_hours summary
      let authWork = 0, authLunch = 0, authOutage = 0;
      for (const d of scheduleDetails) {
        authWork   += d.payroll_day.authorized_hours;
        authLunch  += d.payroll_day.authorized_lunch_hours;
        authOutage += d.payroll_day.authorized_outage_hours ?? 0;
      }
      authWork   = round(authWork);
      authLunch  = round(authLunch);
      authOutage = round(authOutage);

      // Holidays pagados SIN trabajar (holiday_pay_source 'mandatory' o
      // 'paid_holiday' — ver holidayHoursByDate/holidayIsMandatoryByDate más
      // arriba): ya suman a authWork como si fueran horas de Work Shift, pero
      // NADIE los clockea en el Time Clock Wizard (el empleado no fue a trabajar
      // ese día) — así que tcwWork (abajo) viene corto por exactamente esas
      // horas, aunque el pago sea 100% legítimo. Sin este ajuste,
      // tcwShortfallAmount (más abajo) las tomaría como un hueco de asistencia
      // real y las restaría del pago — justo lo contrario de lo pedido por
      // Javier 2026-09-03 para holidays pagados (ej. Labor Day): "esas hrs se
      // tienen que sumar a las hrs del TCW... si no, no se pagarían". holiday_work
      // (SÍ trabajado) queda afuera a propósito: esas horas deberían reflejarse
      // en el TCW real si el empleado de verdad clockeó ese día.
      const holidayPaidNotWorkedHours = round(
        scheduleDetails.reduce((s, d) => {
          const src = (d as any).holiday_pay_source;
          return (src === 'mandatory' || src === 'paid_holiday') ? s + d.payroll_day.authorized_hours : s;
        }, 0),
      );

      // TCW hours summary — usar el total pre-computado (raw, sin redondeo por día)
      // para que coincida con el frontend que también acumula sin redondear cada día
      let tcwWork = round(tcwDaily.totals?.[employeeNumber]?.total_hours ?? 0);
      let tcwLunch = round(
        Object.values(tcwDaily.by_employee?.[employeeNumber] ?? {}).reduce(
          (s: number, day: any) => s + Number(day?.lunch_total_hours ?? 0), 0,
        ),
      );

      // effectiveTcwWork: tcwWork "completado" con las horas de holiday
      // pagado-sin-trabajar de arriba, SOLO para la comparación de
      // payable_hours/shortfall de abajo — time_clock_wizard_hours
      // (payroll_totals, expuesto más abajo) sigue mostrando el tcwWork crudo
      // del reloj checador, sin inflar, para no mentir sobre qué se clockeó de
      // verdad.
      const effectiveTcwWork = round(tcwWork + holidayPaidNotWorkedHours);

      // payable_hours: la fuente real de cuántas horas de Work Shift se pagan — el menor
      // entre TCW (ya completado con holidays pagados-sin-trabajar, ver arriba) y las
      // horas autorizadas ajustadas (Time Off/Extra/Outage). Se usa más abajo en
      // tcwShortfallAmount (única pieza que sí escala el dinero — ver ese comentario
      // para el porqué de NO escalar daysAmount/officePeriodBreakdown directo, que ya
      // se intentó y doble-restaba Time Off/Outage).
      const timeOffHours       = round(eventsByEmployee[employeeNumber]?.timeOffHours ?? 0);
      const extraHoursHrs      = round(eventsByEmployee[employeeNumber]?.extraHours ?? 0);
      const adjustedHours      = round(authWork - timeOffHours + extraHoursHrs - authOutage);
      const payableHours       = effectiveTcwWork > 0 && effectiveTcwWork < adjustedHours ? effectiveTcwWork : adjustedHours;
      const payableHoursSource = effectiveTcwWork > 0 && effectiveTcwWork < adjustedHours ? 'tcw' : 'authorized_hours_with_adjustments';

      // days_amount: suma de day_payable_amount (a rate por hora / día, respeta tramos de
      // employee_rate_history) — BRUTO, sin escalar por payable_hours/authWork.
      //
      // Antes esto se escalaba por (payableHours / authWork), que ya trae metido Time
      // Off y Outage (adjustedHours = authWork − timeOffHours + extraHours − authOutage).
      // Eso los restaba DOS VECES: una acá (encogiendo daysAmount) y otra en
      // totalPayroll, que además suma timeOffAmount/outageAmount como línea propia.
      // Time Off y Outage ya tienen su línea independiente — daysAmount (y el desglose
      // por tramo de rate) debe ser el bruto de Work Shift + Holiday, sin tocar eso.
      // payable_hours/payableHoursSource se siguen calculando y mostrando (Hours
      // Summary) como referencia, pero ya no escalan el dinero.
      const daysAmount = round(
        scheduleDetails.reduce((s, d) => s + d.payroll_day.day_payable_amount, 0),
      );

      // TCW shortfall: daysAmount de arriba es el BRUTO de Work Shift a partir de
      // authorized_hours (correcto, ver comentario de arriba) — pero si el empleado
      // clockeó en el Time Clock Wizard MENOS horas que adjustedHours
      // (payableHoursSource === 'tcw'), esa diferencia nunca se restaba de ningún
      // lado: Time Off/Outage/Extra ya tienen su propia línea (abajo) y no cubren
      // este caso (ausencia sin Time Off/Outage registrado, o TCW simplemente por
      // debajo de lo agendado+ajustado). Bug reportado por Javier 2026-09-03: Payable
      // Hrs ya mostraba el número correcto (min(tcw, adjustedHours)) pero el dinero
      // (Work Shift Amount / Total Payroll Amount) seguía pagando el bruto completo.
      // Se resta acá como línea propia (mismo patrón que Outage/Time Off), a un rate
      // promedio ($/hr implícito en daysAmount) porque el hueco es a nivel de período
      // (tcwWork es un total, sin detalle de a qué día(s) exactos corresponde).
      const tcwShortfallHours  = round(Math.max(0, adjustedHours - payableHours));
      const avgAuthorizedRate  = authWork > 0 ? daysAmount / authWork : 0;
      const tcwShortfallAmount = round(-(tcwShortfallHours * avgAuthorizedRate));

      // Desglose real de cuánto se ganó (y cuántas horas) en cada tramo de
      // rate_office_staff dentro del rango filtrado — bruto, mismo criterio que
      // daysAmount de arriba. También registra qué días quedaron sin ningún tramo
      // que los cubra (hueco en el historial, se pagan $0).
      const officePeriodBreakdown = officePeriods.map((p) => ({
        start_date: p.start_date,
        end_date: p.end_date,
        rate: p.rate,
        amount_earned: 0,
        hours_paid: 0,
        days_paid: 0,
      }));
      const noRateDates: string[] = [];
      for (const d of scheduleDetails) {
        const period = findOfficePeriod(d.date);
        if (period) {
          const bucket = officePeriodBreakdown.find(
            (b) => b.start_date === period.start_date && b.end_date === period.end_date,
          );
          if (bucket) {
            bucket.amount_earned += d.payroll_day.day_payable_amount;
            bucket.hours_paid += d.payroll_day.authorized_hours ?? 0;
            bucket.days_paid += 1;
          }
        } else if ((d.payroll_day.authorized_hours ?? 0) > 0) {
          noRateDates.push(d.date);
        }
      }
      // Valid Rates (Hours Paid / Earned) = lo REALMENTE pagado por Work Shift: el bruto
      // de cada tramo escalado por payableHours / authWork, es decir
      // (rate / hrs autorizadas) * payable hrs. Solo afecta este desglose (display);
      // daysAmount, Work Shift Amount Authorized y totalPayroll NO cambian (Time Off,
      // Outage, Extra y TCW shortfall siguen como líneas propias).
      const payableRatio = authWork > 0 ? payableHours / authWork : 1;
      for (const bucket of officePeriodBreakdown) {
        bucket.amount_earned = round(bucket.amount_earned * payableRatio);
        bucket.hours_paid = round(bucket.hours_paid * payableRatio);
      }

      // time_off y extra_hours: calculamos con getRateForDay directamente (no rawRates)
      const enrichedTimeOff = (eventsByEmployee[employeeNumber]?.timeOffDetails ?? []).map((detail) => {
        const internalRate = isHourlyIncome
          ? getRateForDay(detail.date)
          : (correctedTotalAuthorizedHours > 0 ? getRateForDay(detail.date) / correctedTotalAuthorizedHours : 0);
        const deductedHours = detail.deducted_hours ?? detail.total_hours;
        return {
          ...detail,
          has_rate: hasRateForDay(detail.date),
          rate_period: periodInfoForDay(detail.date),
          internal_rate_per_hour: internalRate,
          calculated_total: round(deductedHours * internalRate),
        };
      });

      const enrichedExtraHours = (eventsByEmployee[employeeNumber]?.extraHoursDetails ?? []).map((detail) => {
        // rate de la fecha de PAGO (effective_date, siempre dentro del período); `date` queda la trabajada
        const rateDate = detail.effective_date ?? detail.date;
        const internalRate = isHourlyIncome
          ? getRateForDay(rateDate)
          : (correctedTotalAuthorizedHours > 0 ? getRateForDay(rateDate) / correctedTotalAuthorizedHours : 0);
        return {
          ...detail,
          has_rate: hasRateForDay(rateDate),
          rate_period: periodInfoForDay(rateDate),
          internal_rate_per_hour: internalRate,
          calculated_total: round(detail.total_hours * internalRate),
        };
      });

      // Outage: deducción independiente, mismo criterio que Time Off — un registro por
      // evento (con reason), enriquecido con el rate del día.
      const enrichedOutage = (metrics.outage_details ?? []).map((detail: any) => {
        const internalRate = isHourlyIncome
          ? getRateForDay(detail.date)
          : (correctedTotalAuthorizedHours > 0 ? getRateForDay(detail.date) / correctedTotalAuthorizedHours : 0);
        return {
          ...detail,
          has_rate: hasRateForDay(detail.date),
          rate_period: periodInfoForDay(detail.date),
          internal_rate_per_hour: internalRate,
          calculated_total: round(detail.total_hours * internalRate),
        };
      });

      const timeOffAmount    = round(-(enrichedTimeOff.reduce((s, d) => s + d.calculated_total, 0)));
      const extraHoursAmount = round(enrichedExtraHours.reduce((s, d) => s + d.calculated_total, 0));
      const outageAmount     = round(-(enrichedOutage.reduce((s, d) => s + d.calculated_total, 0)));
      const compensationsInFavor   = this.sumCompensations(compensationMap[employeeNumber]?.in_favor ?? []);
      const compensationsToDeduct  = round(-this.sumCompensations(compensationMap[employeeNumber]?.to_deduct ?? []));
      const commissionsAmount      = this.sumCommissions(commissionsMap[employeeNumber] ?? []);
      const advancedAmount         = round(-(advancedByEmployee[employeeNumber]?.total_advanced ?? 0));
      const totalPayroll           = round(
        daysAmount + timeOffAmount + extraHoursAmount + outageAmount + tcwShortfallAmount +
        compensationsInFavor + compensationsToDeduct +
        commissionsAmount + advancedAmount,
      );

      return {
        employee_number: emp.employee_number,
        name: emp.name,
        last_name: emp.last_name,
        work_schedule: emp.work_schedule,
        type_of_schedule: emp.type_of_schedule,
        authorized_hours: metrics.total_authorized_hours,
        period: { start_date, end_date },
        days_worked: metrics.days_worked_count,
        schedule_details: scheduleDetails,
        time_off: {
          total_requests: eventsByEmployee[employeeNumber]?.timeOffCount ?? 0,
          total_hours: round(eventsByEmployee[employeeNumber]?.timeOffHours ?? 0),
          details: enrichedTimeOff,
        },
        extra_hours: {
          total_requests: eventsByEmployee[employeeNumber]?.extraHoursCount ?? 0,
          total_hours: round(eventsByEmployee[employeeNumber]?.extraHours ?? 0),
          details: enrichedExtraHours,
        },
        outage: {
          total_requests: enrichedOutage.length,
          total_hours: authOutage,
          details: enrichedOutage,
        },
        advanced_requests: {
          total_requests: advancedByEmployee[employeeNumber]?.requests_count ?? 0,
          total_amount: round(advancedByEmployee[employeeNumber]?.total_advanced ?? 0),
          details: advancedByEmployee[employeeNumber]?.details ?? [],
        },
        // NO se usa el enrichHolidaysWithRate() compartido con getPayrollData: ese
        // saca las horas de metrics.daily_details (Work Shift crudo, sin el override
        // de holidayHoursByDate de arriba) y el rate de rawRates (ACCOUNTING_API,
        // un sistema distinto al que usa el resto de este reporte). Acá se arma local
        // con exactamente lo mismo que ya se pagó en scheduleDetails (holiday override
        // incluido) y el mismo sistema de rate que Daily Log/Valid Rates
        // (employee_rate_history vía getRateForDay/hasRateForDay/periodInfoForDay),
        // para que "Holidays in Range" nunca muestre un número distinto al realmente
        // pagado.
        holidays_in_range: holidaysNormalized.map((holiday) => {
          const matchedDay = scheduleDetails.find((d) => d.date === holiday.date);
          const hours = holidayHoursByDate.has(holiday.date)
            ? holidayHoursByDate.get(holiday.date)!
            : round(matchedDay?.payroll_day?.authorized_hours ?? 0);
          const internalRate = isHourlyIncome
            ? getRateForDay(holiday.date)
            : (correctedTotalAuthorizedHours > 0 ? getRateForDay(holiday.date) / correctedTotalAuthorizedHours : 0);
          return {
            id: holiday.id,
            name: holiday.name,
            date: holiday.date,
            total_hours: hours,
            has_rate: hasRateForDay(holiday.date),
            rate_period: periodInfoForDay(holiday.date),
            calculated_total: round(hours * internalRate),
          };
        }),
        compensation_summary: {
          in_favor: compensationMap[employeeNumber]?.in_favor ?? [],
          to_deduct: compensationMap[employeeNumber]?.to_deduct ?? [],
        },
        commissions_summary: commissionsMap[employeeNumber] ?? [],
        payroll_totals: (() => {
          // timeOffHours/extraHoursHrs/adjustedHours/payableHours/payableHoursSource ya se
          // calcularon arriba (se necesitan antes, para escalar daysAmount) — se reusan acá
          // tal cual, sin recalcular, para que no haya dos fuentes de verdad.
          return {
            authorized_hours: {
              work_hours: authWork,
              lunch_hours: authLunch,
              outage_hours: authOutage,
              total_hours: round(authWork + authLunch),
            },
            time_clock_wizard_hours: tcwWork,
            holiday_paid_hours_not_worked: holidayPaidNotWorkedHours,
            time_off_hours: timeOffHours,
            extra_hours_hours: extraHoursHrs,
            authorized_hours_with_adjustments: adjustedHours,
            payable_hours: payableHours,
            payable_hours_source: payableHoursSource,
            tcw_shortfall_hours: tcwShortfallHours,
            authorized_work_shift_amount: daysAmount,
            time_off_amount: timeOffAmount,
            extra_hours_amount: extraHoursAmount,
            outage_amount: outageAmount,
            tcw_shortfall_amount: tcwShortfallAmount,
            compensations_in_favor_amount: compensationsInFavor,
            compensations_to_deduct_amount: compensationsToDeduct,
            commissions_amount: commissionsAmount,
            advanced_amount: advancedAmount,
            total_payroll_amount: totalPayroll,
          };
        })(),
        rate: {
          type_of_income: emp.type_of_income,
          pay_frequency: emp.pay_frequency,
          type_of_schedule: emp.type_of_schedule,
          payment_method: emp.payment_method,
          assignment_rate: emp.assignment_rate,
          btw_rate: emp.btw_rate,
          class_c_rate: emp.class_c_rate,
          cr_rate: emp.cr_rate,
          ss_rate: emp.ss_rate,
          corporate_rate: emp.corporate_rate,
          mechanics_rate: emp.mechanics_rate,
          office_maintenance: emp.office_maintenance,
          valid_rate: {
            // Tramos reales de employee_rate_history (rate_field=rate_office_staff)
            // aplicados en el rango filtrado, con el monto efectivamente
            // ganado en cada uno. 1 elemento = un solo rate en todo el rango
            // (caso normal); 2+ = el rate cambió a mitad de período.
            office_rate_periods: officePeriodBreakdown,
            // Días dentro del rango con horas autorizadas pero sin ningún
            // tramo de rate_office_staff que los cubra — se pagaron $0.
            // Debe estar siempre vacío en un historial bien cargado; si no,
            // hay que completar el rate en Rates.vue para esas fechas.
            no_rate_days: {
              count: noRateDates.length,
              dates: noRateDates,
            },
          },
        },
      };
    });
  }

  private async fetchAdvancedRequests(
    start_date: string,
    end_date: string,
  ): Promise<Record<string, { total_advanced: number; requests_count: number; details: any[] }>> {
    try {
      const baseUrl = process.env.ACCOUNTING_API;
      // Hacemos el fetch al endpoint filter que me pasaste
      const { data } = await axios.get<any[]>(`${baseUrl}/advanced-request/filter`, {
        params: { status: 'Processed', effective_from: start_date, effective_to: end_date },
        timeout: 8_000,
      });

      const byEmployee: Record<string, { total_advanced: number; requests_count: number; details: any[] }> = {};

      for (const req of data) {
        const empNum = req.employee_data?.employee_number;
        if (!empNum) continue;

        if (!byEmployee[empNum]) {
          byEmployee[empNum] = { total_advanced: 0, requests_count: 0, details: [] };
        }

        const amountStr = req.amount ?? 0;
        const amountNum = parseFloat(amountStr);

        byEmployee[empNum].total_advanced += amountNum;
        byEmployee[empNum].requests_count += 1;

        // Guardamos los detalles de esta solicitud específica
        byEmployee[empNum].details.push({
          id: req.id,
          date: req.date, // Fecha solicitada
          amount: Number(amountNum.toFixed(2)),
          payment_type: req.payment_type,
          processed_date: req.processed_status?.date,
          processed_time: req.processed_status?.time,
          effective_date: req.processed_status?.effective_date || req.processed_status?.date,
        });
      }
      return byEmployee;
    } catch (error) {
      console.error('⚠️  fetchAdvancedRequests falló:', error.message);
      return {};
    }
  }

  /**
   * Activity Report ONE (ACTIVITY_REPORT_ONE_API) exige desde su
   * JwtAuthGuard (backend_activity_report/src/common/guards/jwt-auth.guard.ts)
   * un header `Authorization: Bearer <token>` firmado HS256 con
   * SECRET_KEY_TOKEN. Ese guard solo valida firma + exp (no exige ningún
   * claim puntual), y SECRET_KEY_TOKEN en este .env ya coincide con el que
   * usa ese servicio, así que hr_backend firma su propio token de servicio
   * sin necesidad de llamar a ningún endpoint de login externo.
   */
  private getActivityOneAuthHeaders(): { Authorization: string } {
    const secret = process.env.SECRET_KEY_TOKEN;
    if (!secret) {
      throw new UnauthorizedException(
        'SECRET_KEY_TOKEN no está configurado — requerido para autenticar contra Activity Report ONE.',
      );
    }
    const token = jwt.sign(
      { service: 'hr_backend', purpose: 'activity-report-one-sync' },
      secret,
      { algorithm: 'HS256', expiresIn: '5m' },
    );
    return { Authorization: `Bearer ${token}` };
  }

  private async fetchWorkHoursNewActivity(
    employeeNumbers: string[],
    start_date: string,
    end_date: string,
  ): Promise<Record<string, { total_hours: number; total_minutes: number }>> {
    try {
      const baseUrl = process.env.ACTIVITY_REPORT_ONE_API;
      const url = `${baseUrl}/new-activity/work-hours`;
      console.log(`🔵 [Activity ONE] POST ${url}`);
      const { data } = await axios.post<{ ok: boolean; data: any[] }>(
        url,
        { employee_numbers: employeeNumbers, start_date, end_date },
        { timeout: 10_000, headers: this.getActivityOneAuthHeaders() },
      );
      console.log(`🔵 [Activity ONE] OK -> ${data?.data?.length ?? 0} registros (work-hours)`);

      const map: Record<string, { total_hours: number; total_minutes: number }> = {};
      for (const row of data.data ?? []) {
        map[row.employee_number] = {
          total_hours: row.total_hours,
          total_minutes: row.total_minutes,
        };
      }
      return map;
    } catch (error) {
      console.error(
        `🔴 [Activity ONE] FALLÓ (work-hours) -> status=${error.response?.status ?? 'sin respuesta'} | mensaje="${error.message}"`,
      );
      return {};
    }
  }

  private async fetchWorkHoursActivityReport(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
    start_date: string,
    end_date: string,
  ): Promise<Record<string, { total_hours: number; total_minutes: number }>> {
    try {
      const baseUrl = process.env.VOUT_API;
      const fullNames = employees.map(e => `${e.name} ${e.last_name}`);

      const { data } = await axios.post<{ ok: boolean; data: any[] }>(
        `${baseUrl}/activity_report/work-hours`,
        { full_names: fullNames, start_date, end_date },
        { timeout: 10_000 },
      );

      const norm = (s: string) =>
        s.toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z\s]/g, '')
          .replace(/\s+/g, ' ')
          .trim();

      const nameToNumber = new Map(
        employees.map(e => [norm(`${e.name} ${e.last_name}`), e.employee_number]),
      );

      console.log('VOUT nameToNumber keys:', [...nameToNumber.keys()]);

      const map: Record<string, { total_hours: number; total_minutes: number }> = {};

      for (const row of data.data ?? []) {
        const rowNorm = norm(row.employee_name ?? '');
        const empNumber = nameToNumber.get(rowNorm);

        console.log(`VOUT row: "${row.employee_name}" → norm: "${rowNorm}" → emp: ${empNumber ?? '❌ NO MATCH'}`);

        if (!empNumber) continue;

        map[empNumber] = {
          total_hours: row.total_hours,
          total_minutes: row.total_minutes,
        };
      }

      return map;
    } catch (error) {
      console.error('⚠️  fetchWorkHoursActivityReport falló:', error.message);
      return {};
    }
  }

  private round2(value: number | string | null | undefined): number {
    return Number((Number(value ?? 0) || 0).toFixed(2));
  }

  private normalizeName(value: string | null | undefined): string {
    return String(value ?? '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private tokenizeName(value: string | null | undefined): string[] {
    return this.normalizeName(value).split(/\s+/).filter(Boolean);
  }

  private pickFirst<T = any>(row: any, keys: string[], fallback: T | null = null): T | null {
    for (const key of keys) {
      const value = row?.[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        return value as T;
      }
    }
    return fallback;
  }

  private toClockString(value: any, dateStr?: string): string | null {
    if (value === undefined || value === null) return null;

    const raw = String(value).trim();
    if (!raw || raw === '0' || raw.toLowerCase() === 'null') return null;

    // 24h HH:mm:ss
    if (/^\d{1,2}:\d{2}:\d{2}$/.test(raw)) return raw;

    // 24h HH:mm
    if (/^\d{1,2}:\d{2}$/.test(raw)) return `${raw}:00`;

    // 12h: "9:00 AM", "6:15 PM", "06:15:30 PM"
    const m12 = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
    if (m12) {
      let h = parseInt(m12[1]);
      const min = m12[2];
      const sec = m12[3] ?? '00';
      const mer = m12[4].toUpperCase();
      if (mer === 'PM' && h !== 12) h += 12;
      if (mer === 'AM' && h === 12) h = 0;
      return `${h.toString().padStart(2, '0')}:${min}:${sec}`;
    }

    // ISO timestamp
    const dateObj = new Date(raw);
    if (!isNaN(dateObj.getTime())) {
      if (dateStr) return this.formatToChicago(dateStr, raw);
      return dateObj.toISOString().slice(11, 19);
    }

    return null;
  }

  private diffHoursFromClocks(start: string | null | undefined, end: string | null | undefined): number {
    const startMin = this.timeToMinutes(start);
    const endMin = this.timeToMinutes(end);

    if (startMin === null || endMin === null) return 0;

    let diff = endMin - startMin;
    if (diff < 0) diff += 24 * 60;

    return this.round2(diff / 60);
  }

  private findBestEmployeeNumberFromName(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
    targetName: string | null | undefined,
  ): string | null {
    const targetTokens = this.tokenizeName(targetName);
    if (!targetTokens.length) return null;

    let bestEmployeeNumber: string | null = null;
    let bestScore = 0;

    for (const emp of employees) {
      const variants = [
        `${emp.name} ${emp.last_name}`,
        `${emp.last_name} ${emp.name}`,
        `${String(emp.name || '').split(/\s+/)[0] || ''} ${String(emp.last_name || '').split(/\s+/)[0] || ''}`,
        `${String(emp.last_name || '').split(/\s+/)[0] || ''} ${String(emp.name || '').split(/\s+/)[0] || ''}`,
      ];

      let scoreForEmp = 0;
      for (const variant of variants) {
        const tokens = this.tokenizeName(variant);
        const matches = tokens.filter((t) => targetTokens.includes(t)).length;
        const score = tokens.length && targetTokens.length
          ? matches / Math.min(tokens.length, targetTokens.length)
          : 0;
        if (score > scoreForEmp) scoreForEmp = score;
      }

      if (scoreForEmp > bestScore) {
        bestScore = scoreForEmp;
        bestEmployeeNumber = emp.employee_number;
      }
    }

    return bestScore >= 0.75 ? bestEmployeeNumber : null;
  }

  private async fetchVoutScheduleDailyData(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
    start_date: string,
    end_date: string,
  ): Promise<{ by_employee: Record<string, Record<string, { shift_hours: number }>> }> {
    const voutApi = process.env.VOUT_API || '';
    const internalKey = process.env.INTERNAL_API_KEY || 'nova-hr-internal-2026';

    if (!voutApi) {
      console.warn('[fetchVoutScheduleDailyData] VOUT_API not configured');
      return { by_employee: {} };
    }

    try {
      const resp = await axios.post(
        `${voutApi}/internal/employee-schedule/panel/filter`,
        { start_date, end_date },
        { headers: { 'x-internal-key': internalKey }, timeout: 15_000 },
      );

      const { employees: voutEmployees = [], events = [], fixed = [] } = resp.data ?? {};

      // Map VOUT employee_number → NOVA employee_number via name matching
      const voutToNova: Record<string, string> = {};
      for (const ve of voutEmployees) {
        const novaNum = this.findBestEmployeeNumberFromName(employees, ve.name);
        if (novaNum) voutToNova[ve.employee_number] = novaNum;
      }

      const byEmployee: Record<string, Record<string, { shift_hours: number }>> = {};
      const addHours = (novaNum: string, date: string, hours: number) => {
        if (!byEmployee[novaNum]) byEmployee[novaNum] = {};
        if (!byEmployee[novaNum][date]) byEmployee[novaNum][date] = { shift_hours: 0 };
        byEmployee[novaNum][date].shift_hours = Number(
          (byEmployee[novaNum][date].shift_hours + hours).toFixed(2),
        );
      };

      // ── Variable events ──────────────────────────────────────────────────
      // Group Work Shift events by (employeeNumber, date)
      const workEventsByKey: Record<string, any[]> = {};
      const lunchEventsByKey: Record<string, any[]> = {};
      for (const ev of events) {
        const key = `${ev.employeeNumber}|${ev.date}`;
        if (ev.register === 'Work Shift') {
          if (!workEventsByKey[key]) workEventsByKey[key] = [];
          workEventsByKey[key].push(ev);
        } else if (ev.register === 'Lunch') {
          if (!lunchEventsByKey[key]) lunchEventsByKey[key] = [];
          lunchEventsByKey[key].push(ev);
        }
      }

      const empNumsWithEventsByDate: Record<string, Set<string>> = {};
      for (const ev of events) {
        if (ev.register !== 'Work Shift') continue;
        if (!empNumsWithEventsByDate[ev.employeeNumber])
          empNumsWithEventsByDate[ev.employeeNumber] = new Set();
        empNumsWithEventsByDate[ev.employeeNumber].add(ev.date);
      }

      for (const [key, workEvs] of Object.entries(workEventsByKey)) {
        const [voutEmpNum, date] = key.split('|');
        const novaNum = voutToNova[voutEmpNum];
        if (!novaNum) continue;

        const lunchEvs = lunchEventsByKey[key] ?? [];
        const totalRaw = workEvs.reduce(
          (sum, e) => sum + this.calculateHours(e.start, e.end), 0,
        );
        const lunchDeducted = lunchEvs.reduce(
          (sum, e) => sum + this.calculateHours(e.start, e.end), 0,
        );
        const hours = Math.max(0, totalRaw - lunchDeducted);
        if (hours > 0) addHours(novaNum, date, hours);
      }

      // ── Fixed schedules: iterate every date in range ─────────────────────
      const startDt = new Date(`${start_date}T00:00:00`);
      const endDt = new Date(`${end_date}T00:00:00`);

      for (const d = new Date(startDt); d <= endDt; d.setDate(d.getDate() + 1)) {
        const dateStr = d.toISOString().split('T')[0];
        // ISO weekday: 1=Mon..7=Sun (JS getDay(): 0=Sun..6=Sat)
        const isoWeekday = d.getDay() === 0 ? 7 : d.getDay();

        for (const voutEmpNum of Object.keys(voutToNova)) {
          const novaNum = voutToNova[voutEmpNum];

          // Skip if there are variable events for this employee on this date
          if (empNumsWithEventsByDate[voutEmpNum]?.has(dateStr)) continue;

          const empFixed = fixed.filter((f: any) => f.employeeNumber === voutEmpNum);

          const workShifts = empFixed.filter(
            (f: any) =>
              f.register === 'Work Shift' &&
              Array.isArray(f.weekdays) &&
              f.weekdays.includes(isoWeekday) &&
              f.startDate <= dateStr &&
              (f.endDate == null || f.endDate >= dateStr),
          );
          if (!workShifts.length) continue;

          const lunchFixed = empFixed.find(
            (f: any) =>
              f.register === 'Lunch' &&
              Array.isArray(f.weekdays) &&
              f.weekdays.includes(isoWeekday) &&
              f.startDate <= dateStr &&
              (f.endDate == null || f.endDate >= dateStr),
          );

          const totalRaw = workShifts.reduce(
            (sum: number, f: any) => sum + this.calculateTimeDiff(f.start, f.end), 0,
          );
          const lunchDeducted = lunchFixed
            ? this.calculateTimeDiff(lunchFixed.start, lunchFixed.end)
            : 0;

          const hours = Math.max(0, totalRaw - lunchDeducted);
          if (hours > 0) addHours(novaNum, dateStr, hours);
        }
      }

      return { by_employee: byEmployee };
    } catch (err: any) {
      console.error('[fetchVoutScheduleDailyData] Error:', err?.message);
      return { by_employee: {} };
    }
  }

  private async fetchActivityReportDailyData(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
    start_date: string,
    end_date: string,
  ): Promise<{
    merged_by_employee: Record<string, Record<string, any>>;
    one_by_employee: Record<string, Record<string, any>>;
    vout_by_employee: Record<string, Record<string, any>>;
    totals_one: Record<string, { total_hours: number; total_minutes: number }>;
    totals_vout: Record<string, { total_hours: number; total_minutes: number }>;
  }> {
    const oneByEmployee: Record<string, Record<string, any>> = {};
    const voutByEmployee: Record<string, Record<string, any>> = {};

    const isEmptyLike = (value: any): boolean => {
      if (value === undefined || value === null) return true;
      const raw = String(value).trim().toLowerCase();
      return (
        raw === '' ||
        raw === '0' ||
        raw === 'null' ||
        raw === 'undefined' ||
        raw === 'n/a' ||
        raw === 'na' ||
        raw === 'none' ||
        raw === 'no lunch' ||
        raw === 'no clock in' ||
        raw === 'no clock out'
      );
    };

    const toSafeClock = (value: any, date: string): string | null => {
      if (isEmptyLike(value)) return null;
      return this.toClockString(value, date);
    };

    const buildTotals = (
      source: Record<string, Record<string, any>>,
    ): Record<string, { total_hours: number; total_minutes: number }> => {
      const totals: Record<string, { total_hours: number; total_minutes: number }> = {};

      Object.entries(source).forEach(([employeeNumber, days]) => {
        const totalHours = this.round2(
          Object.values(days).reduce(
            (sum: number, row: any) => sum + Number(row?.worked_hours ?? 0),
            0,
          ),
        );

        totals[employeeNumber] = {
          total_hours: totalHours,
          total_minutes: Math.round(totalHours * 60),
        };
      });

      return totals;
    };

    const upsertActivityRow = (
      target: Record<string, Record<string, any>>,
      provider: 'one' | 'vout',
      row: any,
    ) => {
      const date = this.pickFirst<string>(row, ['date', 'day_date', 'work_date']);
      if (!date) return;

      const rawEmployeeNumber =
        provider === 'one'
          ? this.pickFirst<string>(row, ['employee_number'])
          : null;

      const rawEmployeeName = this.pickFirst<string>(row, [
        'employee_name',
        'full_name',
        'employee',
        'name',
      ]);

      const employeeNumber =
        rawEmployeeNumber ||
        this.findBestEmployeeNumberFromName(employees, rawEmployeeName);

      if (!employeeNumber) return;

      const shiftStart = toSafeClock(
        this.pickFirst(row, ['clock_in', 'time_in', 'in', 'shift_start']),
        date,
      );

      const shiftEnd = toSafeClock(
        this.pickFirst(row, ['clock_out', 'time_out', 'out', 'shift_end']),
        date,
      );

      const lunchStart = toSafeClock(
        this.pickFirst(row, ['lunch_in', 'lunch_start']),
        date,
      );

      const lunchEnd = toSafeClock(
        this.pickFirst(row, ['lunch_out', 'lunch_end']),
        date,
      );

      const rawLunchMinutes = this.pickFirst<number | string>(
        row,
        ['lunch_minutes', 'total_lunch_minutes'],
        null,
      );

      const lunchHours =
        rawLunchMinutes !== null
          ? this.round2(Number(rawLunchMinutes) / 60)
          : this.diffHoursFromClocks(lunchStart, lunchEnd);

      const explicitWorkedHours = this.pickFirst<number | string>(
        row,
        [
          'net_work_hours',
          'worked_hours',
          'total_hours',
          'hours',
          'work_hours',
        ],
        null,
      );

      const explicitWorkedMinutes = this.pickFirst<number | string>(
        row,
        [
          'net_work_minutes',
          'worked_minutes',
          'total_minutes',
          'work_minutes',
        ],
        null,
      );

      const workedHours =
        explicitWorkedHours !== null
          ? this.round2(Number(explicitWorkedHours))
          : explicitWorkedMinutes !== null
            ? this.round2(Number(explicitWorkedMinutes) / 60)
            : this.round2(
              Math.max(0, this.diffHoursFromClocks(shiftStart, shiftEnd) - lunchHours),
            );

      const shiftSpanHours = this.diffHoursFromClocks(shiftStart, shiftEnd);

      const scheduledHours = this.round2(
        Math.max(
          shiftSpanHours,
          workedHours + lunchHours,
        ),
      );

      if (!target[employeeNumber]) {
        target[employeeNumber] = {};
      }

      const current = target[employeeNumber][date] ?? {
        provider,
        employee_name: rawEmployeeName ?? null,
        shift_start: null,
        shift_end: null,
        lunch_start: null,
        lunch_end: null,
        lunch_total_hours: 0,
        scheduled_hours: 0,
        worked_hours: 0,
      };

      if (!current.shift_start) {
        current.shift_start = shiftStart;
      } else {
        const currentStartMin = this.timeToMinutes(current.shift_start);
        const newStartMin = this.timeToMinutes(shiftStart);
        if (
          currentStartMin !== null &&
          newStartMin !== null &&
          newStartMin < currentStartMin
        ) {
          current.shift_start = shiftStart;
        }
      }

      if (!current.shift_end) {
        current.shift_end = shiftEnd;
      } else {
        const currentEndMin = this.timeToMinutes(current.shift_end);
        const newEndMin = this.timeToMinutes(shiftEnd);
        if (
          currentEndMin !== null &&
          newEndMin !== null &&
          newEndMin > currentEndMin
        ) {
          current.shift_end = shiftEnd;
        }
      }

      if (!current.lunch_start) {
        current.lunch_start = lunchStart;
      } else {
        const currentLunchStartMin = this.timeToMinutes(current.lunch_start);
        const newLunchStartMin = this.timeToMinutes(lunchStart);
        if (
          currentLunchStartMin !== null &&
          newLunchStartMin !== null &&
          newLunchStartMin < currentLunchStartMin
        ) {
          current.lunch_start = lunchStart;
        }
      }

      if (!current.lunch_end) {
        current.lunch_end = lunchEnd;
      } else {
        const currentLunchEndMin = this.timeToMinutes(current.lunch_end);
        const newLunchEndMin = this.timeToMinutes(lunchEnd);
        if (
          currentLunchEndMin !== null &&
          newLunchEndMin !== null &&
          newLunchEndMin > currentLunchEndMin
        ) {
          current.lunch_end = lunchEnd;
        }
      }

      current.provider = provider;
      current.employee_name = rawEmployeeName ?? current.employee_name ?? null;
      current.lunch_total_hours = this.round2(
        Math.max(Number(current.lunch_total_hours ?? 0), lunchHours),
      );
      current.worked_hours = this.round2(
        Math.max(Number(current.worked_hours ?? 0), workedHours),
      );
      current.scheduled_hours = this.round2(
        Math.max(
          Number(current.scheduled_hours ?? 0),
          scheduledHours,
          Number(current.worked_hours ?? 0) + Number(current.lunch_total_hours ?? 0),
        ),
      );

      target[employeeNumber][date] = current;
    };

    try {
      const baseUrl = process.env.ACTIVITY_REPORT_ONE_API;
      const url = `${baseUrl}/new-activity/clock-report/data`;
      console.log(`🔵 [Activity ONE] POST ${url}`);
      const { data } = await axios.post(
        url,
        { start_date, end_date },
        { timeout: 15_000, headers: this.getActivityOneAuthHeaders() },
      );
      console.log(`🔵 [Activity ONE] OK -> ${data?.data?.length ?? 0} registros`);

      for (const row of data?.data ?? []) {
        upsertActivityRow(oneByEmployee, 'one', row);
      }
    } catch (error) {
      console.error(
        `🔴 [Activity ONE] FALLÓ -> status=${error.response?.status ?? 'sin respuesta'} | mensaje="${error.message}"`,
      );
    }

    try {
      const baseUrl = process.env.VOUT_API;
      const { data } = await axios.post(
        `${baseUrl}/activity_report/clock-report/data`,
        { start_date, end_date },
        { timeout: 15_000 },
      );

      for (const row of data?.data ?? []) {
        upsertActivityRow(voutByEmployee, 'vout', row);
      }
    } catch (error) {
      console.error('⚠️ Activity VOUT clock-report/data failed:', error.message);
    }

    const mergedByEmployee: Record<string, Record<string, any>> = {};

    for (const emp of employees) {
      const employeeNumber = emp.employee_number;

      const dates = new Set([
        ...Object.keys(oneByEmployee[employeeNumber] ?? {}),
        ...Object.keys(voutByEmployee[employeeNumber] ?? {}),
      ]);

      if (!dates.size) continue;

      mergedByEmployee[employeeNumber] = {};

      for (const date of dates) {
        mergedByEmployee[employeeNumber][date] =
          voutByEmployee[employeeNumber]?.[date] ??
          oneByEmployee[employeeNumber]?.[date] ??
          null;
      }
    }

    return {
      merged_by_employee: mergedByEmployee,
      one_by_employee: oneByEmployee,
      vout_by_employee: voutByEmployee,
      totals_one: buildTotals(oneByEmployee),
      totals_vout: buildTotals(voutByEmployee),
    };
  }

  /**
   * Returns flat daily TCW rows keyed by raw employee name (no matching needed).
   * Used by external services (e.g. vout-api) that do their own name matching.
   */
  async getTcwDailyRows(
    start_date: string,
    end_date: string,
  ): Promise<Array<{ employee_name: string; date: string; worked_hours: number }>> {
    try {
      const rows = await this.timesheetRepository
        .createQueryBuilder('t')
        .where('t.day_date >= :start_date::date', { start_date })
        .andWhere('t.day_date <= :end_date::date', { end_date })
        .orderBy('t.day_date', 'ASC')
        .addOrderBy('t.employee', 'ASC')
        .getMany();

      const toNumber = (v: any) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
      const normalizeDate = (v: any): string | null => {
        if (!v) return null;
        if (typeof v === 'string') return v.slice(0, 10);
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) return null;
        return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      };

      // Group by employee+date, accumulate hours (same logic as fetchTcwDailyData)
      const map: Record<string, Record<string, number>> = {};
      for (const row of rows) {
        const name = String(row.employee || '').trim();
        const date = normalizeDate(row.day_date);
        if (!name || !date) continue;
        const hours = this.round2(Math.max(toNumber(row.hours), toNumber(row.day_wise_total_hours)));
        if (!map[name]) map[name] = {};
        map[name][date] = this.round2(Math.max(map[name][date] ?? 0, hours));
      }

      const result: Array<{ employee_name: string; date: string; worked_hours: number }> = [];
      for (const [employee_name, dayMap] of Object.entries(map)) {
        for (const [date, worked_hours] of Object.entries(dayMap)) {
          result.push({ employee_name, date, worked_hours });
        }
      }
      return result;
    } catch (err: any) {
      console.error('[getTcwDailyRows] error:', err?.message);
      return [];
    }
  }

  async fetchTcwDailyData(
    employees: Array<{ employee_number: string; name: string; last_name: string }>,
    start_date: string,
    end_date: string,
  ): Promise<{
    by_employee: Record<string, Record<string, any>>;
    totals: Record<string, { total_hours: number }>;
  }> {
    try {
      const rows = await this.timesheetRepository
        .createQueryBuilder('t')
        .where('t.day_date >= :start_date::date', { start_date })
        .andWhere('t.day_date <= :end_date::date', { end_date })
        .orderBy('t.day_date', 'ASC')
        .addOrderBy('t.employee', 'ASC')
        .addOrderBy('t.time_in', 'ASC')
        .getMany();

      const byEmployee: Record<string, Record<string, any>> = {};
      const totals: Record<string, { total_hours: number }> = {};
      // Acumulador raw por empleado: suma r.hours sin redondear por registro,
      // igual que lo hace el frontend en HrsAutorizadas (fuente de verdad).
      const rawHoursSumByEmployee: Record<string, number> = {};

      const toNumber = (value: any): number => {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
      };

      const normalizeDate = (value: any): string | null => {
        if (!value) return null;
        if (typeof value === 'string') return value.slice(0, 10);

        const d = new Date(value);
        if (Number.isNaN(d.getTime())) return null;

        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
      };

      const safeClock = (value: any, date: string): string | null => {
        if (value === null || value === undefined || value === '') return null;
        return this.toClockString(value, date);
      };

      const betterMinClock = (current: string | null, incoming: string | null): string | null => {
        if (!incoming) return current;
        if (!current) return incoming;

        const currentMin = this.timeToMinutes(current);
        const incomingMin = this.timeToMinutes(incoming);

        if (currentMin === null) return incoming;
        if (incomingMin === null) return current;

        return incomingMin < currentMin ? incoming : current;
      };

      const betterMaxClock = (current: string | null, incoming: string | null): string | null => {
        if (!incoming) return current;
        if (!current) return incoming;

        const currentMin = this.timeToMinutes(current);
        const incomingMin = this.timeToMinutes(incoming);

        if (currentMin === null) return incoming;
        if (incomingMin === null) return current;

        return incomingMin > currentMin ? incoming : current;
      };

      for (const row of rows) {
        const employeeNumber = this.findBestEmployeeNumberFromName(employees, row.employee);
        if (!employeeNumber) continue;

        const date = normalizeDate(row.day_date);
        if (!date) continue;

        // Acumular r.hours igual que el frontend: sin max ni redondeo por registro
        rawHoursSumByEmployee[employeeNumber] =
          (rawHoursSumByEmployee[employeeNumber] ?? 0) + toNumber(row.hours);

        if (!byEmployee[employeeNumber]) {
          byEmployee[employeeNumber] = {};
        }

        const timeIn = safeClock(row.time_in, date);
        const timeOut = safeClock(row.time_out, date);
        const lunchIn = safeClock(row.lunch_in, date);
        const lunchOut = safeClock(row.lunch_out, date);

        // SOLO usar columnas diarias reales de la entity.
        // NO usar total_hours, total_day_wise_total_hours, total_unpaid_break, etc.
        // porque esas son acumuladas del periodo y contaminan cada día.
        const workedHoursFromRow = this.round2(
          Math.max(
            toNumber(row.hours),
            toNumber(row.day_wise_total_hours),
          ),
        );

        const lunchHoursFromMinutes = this.round2(toNumber(row.lunch_minutes) / 60);
        const lunchHoursFromBreak = this.round2(toNumber(row.unpaid_break));
        const lunchHoursFromClocks = this.diffHoursFromClocks(lunchIn, lunchOut);

        const lunchHours =
          lunchHoursFromMinutes > 0
            ? lunchHoursFromMinutes
            : lunchHoursFromClocks > 0
              ? lunchHoursFromClocks
              : lunchHoursFromBreak;

        const shiftSpanHours = this.diffHoursFromClocks(timeIn, timeOut);

        const workedHours =
          workedHoursFromRow > 0
            ? workedHoursFromRow
            : shiftSpanHours > 0
              ? this.round2(Math.max(0, shiftSpanHours - lunchHours))
              : 0;

        const scheduledHours = this.round2(
          Math.max(
            shiftSpanHours,
            workedHours + lunchHours,
          ),
        );

        const current = byEmployee[employeeNumber][date] ?? {
          employee_name: row.employee ?? null,
          shift_start: null,
          shift_end: null,
          lunch_start: null,
          lunch_end: null,
          lunch_total_hours: 0,
          scheduled_hours: 0,
          worked_hours: 0,
          records_count: 0,
          missing_clock_out: false,
        };

        current.employee_name = row.employee ?? current.employee_name ?? null;
        current.shift_start = betterMinClock(current.shift_start, timeIn);
        current.shift_end = betterMaxClock(current.shift_end, timeOut);
        current.lunch_start = betterMinClock(current.lunch_start, lunchIn);
        current.lunch_end = betterMaxClock(current.lunch_end, lunchOut);

        // Como normalmente ya existe una fila consolidada por empleado/día,
        // aquí tomamos el mejor valor del día y evitamos inflar totales.
        current.lunch_total_hours = this.round2(
          Math.max(toNumber(current.lunch_total_hours), lunchHours),
        );

        current.worked_hours = this.round2(
          Math.max(toNumber(current.worked_hours), workedHours),
        );

        current.scheduled_hours = this.round2(
          Math.max(
            toNumber(current.scheduled_hours),
            scheduledHours,
            toNumber(current.worked_hours) + toNumber(current.lunch_total_hours),
          ),
        );

        current.records_count += 1;
        current.missing_clock_out =
          current.missing_clock_out || (!!timeIn && !timeOut);

        byEmployee[employeeNumber][date] = current;
      }

      Object.entries(byEmployee).forEach(([employeeNumber]) => {
        // Total usando r.hours raw (misma fuente y lógica que HrsAutorizadas):
        // sum de todos los registros sin redondeo intermedio, redondeo una sola vez al final.
        totals[employeeNumber] = {
          total_hours: this.round2(rawHoursSumByEmployee[employeeNumber] ?? 0),
        };
      });

      return { by_employee: byEmployee, totals };
    } catch (error) {
      console.error('⚠️ fetchTcwDailyData falló:', error.message);
      return { by_employee: {}, totals: {} };
    }
  }


  async exportClockComparisonExcel(
    start_date: string,
    end_date: string,
  ): Promise<Buffer> {

    const tcwRecords = await this.timesheetRepository
      .createQueryBuilder('t')
      .where('t.day_date >= :start_date::date', { start_date })
      .andWhere('t.day_date <= :end_date::date', { end_date })
      .orderBy('t.day_date', 'ASC')
      .addOrderBy('t.employee', 'ASC')
      .getMany();

    let activityOneData: any[] = [];
    try {
      const baseUrl = process.env.ACTIVITY_REPORT_ONE_API;
      const url = `${baseUrl}/new-activity/clock-report/data`;
      console.log(`🔵 [Activity ONE] POST ${url}`);
      const { data } = await axios.post(
        url,
        { start_date, end_date },
        { timeout: 15_000, headers: this.getActivityOneAuthHeaders() },
      );
      activityOneData = data?.data ?? [];
      console.log(`🔵 [Activity ONE] OK -> ${activityOneData.length} registros`);
    } catch (error) {
      console.error(
        `🔴 [Activity ONE] FALLÓ -> status=${error.response?.status ?? 'sin respuesta'} | mensaje="${error.message}"`,
      );
    }

    let activityVoutData: any[] = [];
    try {
      const baseUrl = process.env.VOUT_API;
      const { data } = await axios.post(
        `${baseUrl}/activity_report/clock-report/data`,
        { start_date, end_date },
        { timeout: 15_000 },
      );
      activityVoutData = data?.data ?? [];
    } catch (error) {
      console.error('⚠️ Activity VOUT clock-report/data failed:', error.message);
    }

    const norm = (s: string) =>
      s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();

    const tokenize = (s: string) => norm(s).split(/\s+/).filter(Boolean);

    const matchScore = (a: string, b: string): number => {
      const ta = tokenize(a); const tb = tokenize(b);
      if (!ta.length || !tb.length) return 0;
      return ta.filter(t => tb.includes(t)).length / Math.min(ta.length, tb.length);
    };

    const formatTo24Hours = (t: string | null): string => {
      if (!t || t === '—' || t.toLowerCase().includes('no clock') || t.toLowerCase().includes('no lunch')) return t || '—';
      const match = t.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM|am|pm)?$/);
      if (!match) return t;

      let h = parseInt(match[1], 10);
      const m = match[2];
      const mer = match[4]?.toUpperCase();

      if (mer === 'PM' && h !== 12) h += 12;
      if (mer === 'AM' && h === 12) h = 0;

      return `${h.toString().padStart(2, '0')}:${m}${match[3] ? `:${match[3]}` : ''}`;
    };

    const parseTimeToMinutes = (t: string | null): number | null => {
      if (!t || t === '—' || t.toLowerCase().includes('no clock') || t.toLowerCase().includes('no lunch')) return null;
      const m24 = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (m24) return parseInt(m24[1]) * 60 + parseInt(m24[2]);
      const m12 = t.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
      if (m12) {
        let h = parseInt(m12[1]); const m = parseInt(m12[2]); const mer = m12[3].toUpperCase();
        if (mer === 'PM' && h !== 12) h += 12;
        if (mer === 'AM' && h === 12) h = 0;
        return h * 60 + m;
      }
      return null;
    };

    const diffLabel = (minsDiff: number): string => {
      const abs = Math.abs(minsDiff); const sign = minsDiff >= 0 ? '+' : '-';
      const h = Math.floor(abs / 60); const m = abs % 60;
      return h > 0 ? `${sign}${h}h ${m}m` : `${sign}${m}m`;
    };

    const actOneIndex = new Map<string, Map<string, any>>();
    const actVoutIndex = new Map<string, Map<string, any>>();

    for (const row of activityOneData) {
      const n = norm(row.employee_name ?? '');
      if (!actOneIndex.has(n)) actOneIndex.set(n, new Map());
      actOneIndex.get(n)!.set(row.date, row);
    }
    for (const row of activityVoutData) {
      const n = norm(row.employee_name ?? '');
      if (!actVoutIndex.has(n)) actVoutIndex.set(n, new Map());
      actVoutIndex.get(n)!.set(row.date, row);
    }

    const findEntry = (index: Map<string, Map<string, any>>, tcwName: string, date: string) => {
      let bestKey = ''; let bestScore = 0;
      for (const [n] of index) {
        const s = matchScore(tcwName, n);
        if (s > bestScore) { bestScore = s; bestKey = n; }
      }
      if (bestKey && bestScore >= 0.75) return index.get(bestKey)?.get(date) ?? null;
      return null;
    };

    const rows: any[] = [];

    for (const r of tcwRecords) {
      const tcwName = r.employee;
      const date = r.day_date;

      const totalHours = parseFloat(String(r.hours ?? 0));
      const tcwIn = formatTo24Hours(r.time_in);
      const tcwOut = formatTo24Hours(r.time_out);

      let tcwLunchIn = 'No lunch';
      let tcwLunchOut = 'No lunch';
      let tcwLunchMins = Number(r.lunch_minutes) || 0;

      // ── AQUÍ: Corrección del default warning ──
      let tcwLunchWarning = '— Not registered';

      if (r.lunch_in && r.lunch_out) {
        tcwLunchIn = formatTo24Hours(r.lunch_in);
        tcwLunchOut = formatTo24Hours(r.lunch_out);
        tcwLunchWarning = tcwLunchMins > 60 ? '⚠️ Lunch exceeded 60 min' : '✅ OK';
      }

      const oneEntry = findEntry(actOneIndex, tcwName, date);
      const voutEntry = findEntry(actVoutIndex, tcwName, date);
      const matchedEntry = voutEntry ?? oneEntry ?? null;
      const matchSource = voutEntry ? 'Activity VOUT' : oneEntry ? 'Activity ONE' : '—';

      const matchedIn = matchedEntry ? parseTimeToMinutes(matchedEntry.clock_in) : null;
      const matchedOut = matchedEntry ? parseTimeToMinutes(matchedEntry.clock_out) : null;

      let matchedHours = '—';
      if (matchedEntry && matchedEntry.net_work_hours != null) {
        matchedHours = Number(matchedEntry.net_work_hours).toFixed(2);
      }

      const actLunchIn = matchedEntry?.lunch_start && matchedEntry.lunch_start !== 'No lunch' ? matchedEntry.lunch_start : '—';
      const actLunchOut = matchedEntry?.lunch_end && matchedEntry.lunch_end !== 'No lunch' ? matchedEntry.lunch_end : '—';
      const actLunchMins = matchedEntry?.lunch_minutes ?? 0;
      let actLunchWarning = '—';

      // ── AQUÍ: Corrección del default warning ──
      if (matchedEntry) {
        if (actLunchIn === '—' || actLunchMins === 0) {
          actLunchWarning = '— Not registered';
        } else if (actLunchMins > 60) {
          actLunchWarning = '⚠️ Lunch exceeded 60 min';
        } else {
          actLunchWarning = '✅ OK';
        }
      }

      const tcwInMins = parseTimeToMinutes(tcwIn);
      let inDiffMins: number | null = null; let inDiffStr = '—';
      if (tcwInMins !== null && matchedIn !== null) {
        inDiffMins = matchedIn - tcwInMins;
        inDiffStr = Math.abs(inDiffMins) > 3 ? `⚠️ ${diffLabel(inDiffMins)}` : `✅ ${diffLabel(inDiffMins)}`;
      }

      const tcwOutMins = parseTimeToMinutes(tcwOut);
      let outDiffMins: number | null = null; let outDiffStr = '—';
      if (tcwOutMins !== null && matchedOut !== null) {
        outDiffMins = matchedOut - tcwOutMins;
        outDiffStr = Math.abs(outDiffMins) > 3 ? `⚠️ ${diffLabel(outDiffMins)}` : `✅ ${diffLabel(outDiffMins)}`;
      }

      const actLunchInMins = parseTimeToMinutes(actLunchIn);
      const actLunchOutMins = parseTimeToMinutes(actLunchOut);
      const parsedTcwLunchInMins = parseTimeToMinutes(tcwLunchIn);
      const parsedTcwLunchOutMins = parseTimeToMinutes(tcwLunchOut);

      let lunchInDiffMins: number | null = null; let lunchInDiffStr = '—';
      let lunchOutDiffMins: number | null = null; let lunchOutDiffStr = '—';
      let lunchDiffStatus = '— NO DATA';

      if (!matchedEntry) {
        lunchDiffStatus = '— NO DATA';
      } else {
        const tcwHasLunch = parsedTcwLunchInMins !== null;
        const actHasLunch = actLunchInMins !== null;

        if (!tcwHasLunch && !actHasLunch) {
          lunchInDiffStr = '—';
          lunchInDiffMins = null;
          lunchOutDiffStr = '—';
          lunchOutDiffMins = null;
          lunchDiffStatus = '— NO DATA';
        } else if (tcwHasLunch && !actHasLunch) {
          lunchInDiffStr = '⚠️ Missing in Activity';
          lunchOutDiffStr = '⚠️ Missing in Activity';
          lunchDiffStatus = '⚠️ REVIEW REQUIRED';
        } else if (!tcwHasLunch && actHasLunch) {
          lunchInDiffStr = '⚠️ Missing in TCW';
          lunchOutDiffStr = '⚠️ Missing in TCW';
          lunchDiffStatus = '⚠️ REVIEW REQUIRED';
        } else {
          lunchInDiffMins = actLunchInMins! - parsedTcwLunchInMins!;
          lunchInDiffStr = Math.abs(lunchInDiffMins) > 3 ? `⚠️ ${diffLabel(lunchInDiffMins)}` : `✅ ${diffLabel(lunchInDiffMins)}`;

          lunchOutDiffMins = actLunchOutMins! - parsedTcwLunchOutMins!;
          lunchOutDiffStr = Math.abs(lunchOutDiffMins) > 3 ? `⚠️ ${diffLabel(lunchOutDiffMins)}` : `✅ ${diffLabel(lunchOutDiffMins)}`;

          lunchDiffStatus = Math.abs(lunchInDiffMins) > 3 || Math.abs(lunchOutDiffMins) > 3 ? '⚠️ REVIEW REQUIRED' : '✅ OK';
        }
      }

      let clockOutLabel = '—';
      if (matchedEntry) {
        if (matchedEntry.clock_out_status === 'registered') {
          clockOutLabel = '✅ Clock Out registered';
        } else if (matchedEntry.clock_out_status === 'no_clock_out') {
          clockOutLabel = `🟠 NO CLOCK OUT — Last interaction found in ${matchSource}. Please verify the missing Clock Out in ${matchSource}.`;
        } else if (matchedEntry.clock_out_status === 'no_records') {
          clockOutLabel = `🟠 NO CLOCK OUT — No activity records found in ${matchSource}. Please verify in ${matchSource}.`;
        }
      }

      const tcwClockOutStatus = tcwOut === '—' ? '🟠 Missing Clock Out in TCW — Please verify and correct the missing Clock Out entry.' : '✅ OK';
      const hasInWarning = inDiffMins !== null && Math.abs(inDiffMins) > 3;
      const hasOutWarning = outDiffMins !== null && Math.abs(outDiffMins) > 3;
      const hasAnyData = inDiffMins !== null || outDiffMins !== null;
      const clockDiffStatus = !hasAnyData ? '— NO DATA' : hasInWarning || hasOutWarning ? '⚠️ REVIEW REQUIRED' : '✅ OK';

      rows.push({
        date,
        tcw_employee: tcwName,
        tcw_clock_in: tcwIn,
        tcw_clock_out: tcwOut,
        tcw_clock_out_status: tcwClockOutStatus,
        tcw_hours: parseFloat(totalHours.toFixed(2)).toString(),
        tcw_lunch_in: tcwLunchIn,
        tcw_lunch_out: tcwLunchOut,
        tcw_lunch_minutes: `${tcwLunchMins} min`,
        tcw_lunch_warning: tcwLunchWarning,
        activity_employee: matchedEntry?.employee_name ?? '—',
        activity_total_hours: matchedHours,
        activity_clock_in: matchedEntry?.clock_in ?? '—',
        in_diff: inDiffStr,
        activity_clock_out: matchedEntry?.clock_out ?? '—',
        out_diff: outDiffStr,
        activity_status: clockOutLabel,
        activity_lunch_in: actLunchIn,
        lunch_in_diff: lunchInDiffStr,
        activity_lunch_out: actLunchOut,
        lunch_out_diff: lunchOutDiffStr,
        activity_lunch_minutes: matchedEntry ? `${actLunchMins} min` : '—',
        activity_lunch_warning: actLunchWarning,
        match_source: matchSource,
        match_result: matchedEntry ? '✅ Match found' : '⚠️ No match found',
        clock_diff_status: clockDiffStatus,
        lunch_diff_status: lunchDiffStatus,
        _in_diff_mins: inDiffMins,
        _out_diff_mins: outDiffMins,
        _lunch_in_diff_mins: lunchInDiffMins,
        _lunch_out_diff_mins: lunchOutDiffMins,
        _has_warning: clockOutLabel.startsWith('🟠'),
        _has_no_match: !matchedEntry,
        _has_tcw_missing_clock_out: tcwOut === '—',
      });
    }

    const colKeys = [
      'date', 'tcw_employee', 'tcw_clock_in', 'tcw_clock_out', 'tcw_clock_out_status', 'tcw_hours',
      'tcw_lunch_in', 'tcw_lunch_out', 'tcw_lunch_minutes', 'tcw_lunch_warning',
      'activity_employee', 'activity_total_hours', 'activity_clock_in', 'in_diff',
      'activity_clock_out', 'out_diff', 'activity_status',
      'activity_lunch_in', 'lunch_in_diff', 'activity_lunch_out', 'lunch_out_diff', 'activity_lunch_minutes', 'activity_lunch_warning',
      'match_source', 'match_result', 'clock_diff_status', 'lunch_diff_status',
    ];

    const headers = [
      'Date', 'TCW — Employee', 'TCW — Clock In', 'TCW — Clock Out', 'TCW — Clock Out Status', 'TCW — Hours',
      'TCW — Lunch In', 'TCW — Lunch Out', 'TCW — Lunch Mins', 'TCW — Lunch Status',
      'Activity — Employee', 'Activity — Total Hrs', 'Activity — Clock In', '⚡ In Diff',
      'Activity — Clock Out', '⚡ Out Diff', 'Activity — Status',
      'Activity — Lunch In', '⚡ L-In Diff', 'Activity — Lunch Out', '⚡ L-Out Diff', 'Activity — Lunch Mins', 'Activity — Lunch Status',
      '📌 Source', 'Match Result', '⚡ Clock Diff Status', '⚡ Lunch Diff Status',
    ];

    const colWidths = headers.map(h => h.length + 4);
    for (const row of rows) {
      colKeys.forEach((key, i) => {
        const val = String((row as any)[key] ?? '');
        if (val.length + 4 > colWidths[i]) colWidths[i] = val.length + 4;
      });
    }
    const finalWidths = colWidths.map(w => Math.min(Math.max(w, 10), 60));

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Nova ONE';
    wb.created = new Date();

    const ws = wb.addWorksheet('Clock Comparison', {
      properties: { tabColor: { argb: 'FF1A2C4E' } },
    });

    ws.columns = colKeys.map((key, i) => ({
      header: headers[i],
      key,
      width: finalWidths[i],
    }));

    const TOTAL_COLS = colKeys.length;

    const applyBorder = (cell: ExcelJS.Cell) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } },
      };
    };

    const headerFills: Record<number, string> = {
      1: 'FF1A2C4E',
      2: 'FF2E5090', 3: 'FF2E5090', 4: 'FF2E5090', 5: 'FF2E5090', 6: 'FF2E5090', 7: 'FF2E5090', 8: 'FF2E5090', 9: 'FF2E5090', 10: 'FF2E5090',
      11: 'FF1565C0', 12: 'FF1565C0', 13: 'FF1565C0', 14: 'FF0D47A1', 15: 'FF1565C0', 16: 'FF0D47A1', 17: 'FF1565C0',
      18: 'FF1565C0', 19: 'FF0D47A1', 20: 'FF1565C0', 21: 'FF0D47A1', 22: 'FF1565C0', 23: 'FF1565C0',
      24: 'FF4A148C', 25: 'FF37474F', 26: 'FF7D4F00', 27: 'FF7D4F00',
    };

    const headerRow = ws.getRow(1);
    headerRow.height = 26;

    for (let c = 1; c <= TOTAL_COLS; c++) {
      const cell = headerRow.getCell(c);
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: headerFills[c] ?? 'FF1A2C4E' } };
      applyBorder(cell);
    }

    const setWarningCell = (cell: ExcelJS.Cell, value: string) => {
      if (value.includes('⚠️') || value.includes('Missing')) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
        cell.font = { bold: true, color: { argb: 'FFB45309' }, size: 10 };
      } else if (value.includes('✅')) {
        cell.font = { color: { argb: 'FF27AE60' }, size: 10 };
      } else {
        cell.font = { color: { argb: 'FFAAAAAA' }, size: 10 };
      }
    }

    for (const row of rows) {
      const { _in_diff_mins, _out_diff_mins, _lunch_in_diff_mins, _lunch_out_diff_mins, _has_warning, _has_no_match, _has_tcw_missing_clock_out, ...rowData } = row;
      const excelRow = ws.addRow(rowData);
      excelRow.height = 24;

      for (let c = 1; c <= TOTAL_COLS; c++) {
        const cell = excelRow.getCell(c);
        cell.alignment = { vertical: 'middle', wrapText: false };
        applyBorder(cell);
      }

      for (let c = 2; c <= 10; c++) {
        excelRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4FF' } };
      }

      const col5 = excelRow.getCell(5);
      if (_has_tcw_missing_clock_out) {
        col5.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE8E8' } };
        col5.font = { bold: true, color: { argb: 'FFC0392B' }, size: 10 };
        col5.alignment = { vertical: 'middle', wrapText: true };
      } else {
        col5.font = { color: { argb: 'FF27AE60' }, size: 10 };
      }

      setWarningCell(excelRow.getCell(10), row.tcw_lunch_warning);
      setWarningCell(excelRow.getCell(23), row.activity_lunch_warning);

      const sourceCell = excelRow.getCell(24);
      if (row.match_source === 'Activity ONE') sourceCell.font = { bold: true, color: { argb: 'FF1565C0' }, size: 10 };
      if (row.match_source === 'Activity VOUT') sourceCell.font = { bold: true, color: { argb: 'FF4A148C' }, size: 10 };

      setWarningCell(excelRow.getCell(14), row.in_diff);
      setWarningCell(excelRow.getCell(16), row.out_diff);
      setWarningCell(excelRow.getCell(19), row.lunch_in_diff);
      setWarningCell(excelRow.getCell(21), row.lunch_out_diff);

      if (_has_warning) {
        const col15 = excelRow.getCell(15);
        col15.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE8E8' } };
        col15.font = { bold: true, color: { argb: 'FFC0392B' }, size: 10 };

        const col17 = excelRow.getCell(17);
        col17.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE8E8' } };
        col17.font = { bold: true, color: { argb: 'FFC0392B' }, size: 10 };
        col17.alignment = { vertical: 'middle', wrapText: true };
      }

      if (_has_no_match) {
        const matchCell = excelRow.getCell(25);
        matchCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
        matchCell.font = { bold: true, color: { argb: 'FF856404' }, size: 10 };

        for (let c = 11; c <= 23; c++) {
          excelRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
          excelRow.getCell(c).font = { color: { argb: 'FFAAAAAA' } };
        }
      } else {
        excelRow.getCell(25).font = { color: { argb: 'FF27AE60' }, size: 10 };
      }

      setWarningCell(excelRow.getCell(26), row.clock_diff_status);
      setWarningCell(excelRow.getCell(27), row.lunch_diff_status);
    }

    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: TOTAL_COLS } };

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  async getClockComparisonData(
    start_date: string,
    end_date: string,
  ): Promise<{
    date: string;
    tcw_employee: string;
    tcw_clock_in: string;
    tcw_clock_out: string;
    tcw_clock_out_status: string;
    tcw_hours: string;
    tcw_lunch_in: string;
    tcw_lunch_out: string;
    tcw_lunch_minutes: number;
    tcw_lunch_warning: string;
    activity_employee: string;
    activity_total_hours: string;
    activity_clock_in: string;
    in_diff: string;
    in_diff_mins: number | null;
    activity_clock_out: string;
    out_diff: string;
    out_diff_mins: number | null;
    activity_status: string;
    activity_lunch_in: string;
    lunch_in_diff: string;
    lunch_in_diff_mins: number | null;
    activity_lunch_out: string;
    lunch_out_diff: string;
    lunch_out_diff_mins: number | null;
    activity_lunch_minutes: number;
    activity_lunch_warning: string;
    match_source: string;
    match_result: string;
    has_tcw_missing_clock_out: boolean;
    has_activity_clock_out_warning: boolean;
    has_no_match: boolean;
    clock_diff_status: 'OK' | 'REVIEW_REQUIRED' | 'NO_DATA';
    lunch_diff_status: 'OK' | 'REVIEW_REQUIRED' | 'NO_DATA';
  }[]> {
    const extractTimeParts = (
      value: string | null | undefined,
    ): { hh: string; mm: string; ss: string } | null => {
      if (!value) return null;

      const raw = String(value).trim();
      if (!raw || raw === '—') return null;

      const match = raw.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
      if (!match) return null;

      return {
        hh: match[1].padStart(2, '0'),
        mm: match[2],
        ss: (match[3] ?? '00').padStart(2, '0'),
      };
    };

    const formatHHMM = (value: string | null | undefined): string => {
      const parts = extractTimeParts(value);
      if (!parts) return '—';
      return `${parts.hh}:${parts.mm}`;
    };

    const formatHHMMSS = (value: string | null | undefined): string => {
      const parts = extractTimeParts(value);
      if (!parts) return '—';
      return `${parts.hh}:${parts.mm}:${parts.ss}`;
    };

    const toMinutes = (value: string | null | undefined): number | null => {
      const parts = extractTimeParts(value);
      if (!parts) return null;
      return this.timeToMinutes(`${parts.hh}:${parts.mm}:${parts.ss}`);
    };

    const diffLabel = (minsDiff: number): string => {
      const abs = Math.abs(minsDiff);
      const sign = minsDiff >= 0 ? '+' : '-';
      const h = Math.floor(abs / 60);
      const m = abs % 60;
      return h > 0 ? `${sign}${h}h ${m}m` : `${sign}${m}m`;
    };

    const formatHoursTrimmed = (value: number | null | undefined): string => {
      return parseFloat(Number(value ?? 0).toFixed(2)).toString();
    };

    const formatHoursFixed = (value: number | null | undefined): string => {
      return Number(value ?? 0).toFixed(2);
    };

    const hoursToMinutes = (value: number | null | undefined): number => {
      return Math.max(0, Math.round(Number(value ?? 0) * 60));
    };

    const sourceLabel = (source: string | null | undefined): string => {
      const raw = String(source ?? '').trim().toLowerCase();
      if (raw === 'vout') return 'Activity VOUT';
      if (raw === 'one') return 'Activity ONE';
      return 'Activity';
    };

    const buildDiff = (
      tcwMinutes: number | null,
      activityMinutes: number | null,
    ): { mins: number | null; label: string } => {
      if (tcwMinutes === null || activityMinutes === null) {
        return { mins: null, label: '—' };
      }

      const mins = activityMinutes - tcwMinutes;
      return {
        mins,
        label: Math.abs(mins) > 3 ? `⚠️ ${diffLabel(mins)}` : `✅ ${diffLabel(mins)}`,
      };
    };

    let fixedPayroll: any[] = [];
    let variablePayroll: any[] = [];

    const [fixedResult, variableResult] = await Promise.allSettled([
      this.getPayrollData('fixed' as WorkSchedule, start_date, end_date),
      this.getPayrollData('variable' as WorkSchedule, start_date, end_date),
    ]);

    if (fixedResult.status === 'fulfilled') {
      fixedPayroll = Array.isArray(fixedResult.value) ? fixedResult.value : [];
    } else {
      console.error('⚠️ getClockComparisonData fixed payroll failed:', fixedResult.reason?.message ?? fixedResult.reason);
    }

    if (variableResult.status === 'fulfilled') {
      variablePayroll = Array.isArray(variableResult.value) ? variableResult.value : [];
    } else {
      console.error('⚠️ getClockComparisonData variable payroll failed:', variableResult.reason?.message ?? variableResult.reason);
    }

    if (
      fixedResult.status === 'rejected' &&
      variableResult.status === 'rejected'
    ) {
      throw new InternalServerErrorException(
        'Failed to build clock comparison data',
      );
    }

    const payrollEmployees = [...fixedPayroll, ...variablePayroll];
    const rows: Array<{
      date: string;
      tcw_employee: string;
      tcw_clock_in: string;
      tcw_clock_out: string;
      tcw_clock_out_status: string;
      tcw_hours: string;
      tcw_lunch_in: string;
      tcw_lunch_out: string;
      tcw_lunch_minutes: number;
      tcw_lunch_warning: string;
      activity_employee: string;
      activity_total_hours: string;
      activity_clock_in: string;
      in_diff: string;
      in_diff_mins: number | null;
      activity_clock_out: string;
      out_diff: string;
      out_diff_mins: number | null;
      activity_status: string;
      activity_lunch_in: string;
      lunch_in_diff: string;
      lunch_in_diff_mins: number | null;
      activity_lunch_out: string;
      lunch_out_diff: string;
      lunch_out_diff_mins: number | null;
      activity_lunch_minutes: number;
      activity_lunch_warning: string;
      match_source: string;
      match_result: string;
      has_tcw_missing_clock_out: boolean;
      has_activity_clock_out_warning: boolean;
      has_no_match: boolean;
      clock_diff_status: 'OK' | 'REVIEW_REQUIRED' | 'NO_DATA';
      lunch_diff_status: 'OK' | 'REVIEW_REQUIRED' | 'NO_DATA';
    }> = [];

    const seen = new Set<string>();

    for (const emp of payrollEmployees) {
      const employeeNumber = String(emp?.employee_number ?? '');
      const scheduleDetails = Array.isArray(emp?.schedule_details)
        ? emp.schedule_details
        : [];

      for (const day of scheduleDetails) {
        const date = String(day?.date ?? '');
        const tcw = day?.time_clock_wizard ?? null;
        const activity = day?.activity_report ?? null;

        // Esta vista se basa en días con TCW, igual que la comparación original.
        if (!tcw || !date) continue;

        const uniqueKey = `${employeeNumber}__${date}`;
        if (seen.has(uniqueKey)) continue;
        seen.add(uniqueKey);

        const tcwEmployee = String(
          tcw?.employee_name ??
          `${emp?.last_name ?? ''} ${emp?.name ?? ''}`.trim() ??
          '—',
        );

        const tcwClockIn = tcw?.shift_start ? formatHHMM(tcw.shift_start) : '—';
        const tcwClockOut = tcw?.shift_end ? formatHHMM(tcw.shift_end) : '—';
        const tcwMissingClockOut = Boolean(
          tcw?.missing_clock_out || !tcw?.shift_end,
        );

        const tcwHours = formatHoursTrimmed(Number(tcw?.worked_hours ?? 0));

        const tcwLunchIn = tcw?.lunch_start ? formatHHMM(tcw.lunch_start) : 'No lunch';
        const tcwLunchOut = tcw?.lunch_end ? formatHHMM(tcw.lunch_end) : 'No lunch';
        const tcwLunchMinutes = tcw?.lunch_start && tcw?.lunch_end
          ? hoursToMinutes(tcw?.lunch_total_hours)
          : 0;

        let tcwLunchWarning = '— Not registered';
        if (tcw?.lunch_start && tcw?.lunch_end) {
          tcwLunchWarning =
            tcwLunchMinutes > 60 ? '⚠️ Lunch exceeded 60 min' : '✅ OK';
        }

        const hasActivity = Boolean(activity);
        const matchSource = hasActivity ? sourceLabel(activity?.source) : '—';

        const activityEmployee = hasActivity
          ? String(activity?.employee_name ?? '—')
          : '—';

        const activityClockIn = hasActivity && activity?.shift_start
          ? formatHHMMSS(activity.shift_start)
          : '—';

        const activityClockOut = hasActivity && activity?.shift_end
          ? formatHHMMSS(activity.shift_end)
          : '—';

        const activityHours = hasActivity
          ? formatHoursFixed(Number(activity?.worked_hours ?? 0))
          : '—';

        const activityLunchIn = hasActivity
          ? activity?.lunch_start
            ? formatHHMMSS(activity.lunch_start)
            : 'No lunch'
          : '—';

        const activityLunchOut = hasActivity
          ? activity?.lunch_end
            ? formatHHMMSS(activity.lunch_end)
            : 'No lunch'
          : '—';

        const activityLunchMinutes =
          hasActivity && activity?.lunch_start && activity?.lunch_end
            ? hoursToMinutes(activity?.lunch_total_hours)
            : 0;

        let activityLunchWarning = '—';
        if (hasActivity) {
          if (!activity?.lunch_start || !activity?.lunch_end || activityLunchMinutes === 0) {
            activityLunchWarning = '— Not registered';
          } else if (activityLunchMinutes > 60) {
            activityLunchWarning = '⚠️ Lunch exceeded 60 min';
          } else {
            activityLunchWarning = '✅ OK';
          }
        }

        const inDiff = buildDiff(
          toMinutes(tcw?.shift_start),
          toMinutes(activity?.shift_start),
        );

        const outDiff = buildDiff(
          toMinutes(tcw?.shift_end),
          toMinutes(activity?.shift_end),
        );

        const tcwHasLunch =
          toMinutes(tcw?.lunch_start) !== null && toMinutes(tcw?.lunch_end) !== null;

        const activityHasLunch =
          toMinutes(activity?.lunch_start) !== null &&
          toMinutes(activity?.lunch_end) !== null;

        let lunchInDiffMins: number | null = null;
        let lunchInDiffStr = '—';
        let lunchOutDiffMins: number | null = null;
        let lunchOutDiffStr = '—';
        let lunchDiffStatus: 'OK' | 'REVIEW_REQUIRED' | 'NO_DATA' = 'NO_DATA';

        if (!hasActivity) {
          lunchDiffStatus = 'NO_DATA';
        } else if (!tcwHasLunch && !activityHasLunch) {
          lunchDiffStatus = 'NO_DATA';
        } else if (tcwHasLunch && !activityHasLunch) {
          lunchInDiffStr = '⚠️ Missing in Activity';
          lunchOutDiffStr = '⚠️ Missing in Activity';
          lunchDiffStatus = 'REVIEW_REQUIRED';
        } else if (!tcwHasLunch && activityHasLunch) {
          lunchInDiffStr = '⚠️ Missing in TCW';
          lunchOutDiffStr = '⚠️ Missing in TCW';
          lunchDiffStatus = 'REVIEW_REQUIRED';
        } else {
          lunchInDiffMins =
            toMinutes(activity?.lunch_start)! - toMinutes(tcw?.lunch_start)!;
          lunchOutDiffMins =
            toMinutes(activity?.lunch_end)! - toMinutes(tcw?.lunch_end)!;

          lunchInDiffStr =
            Math.abs(lunchInDiffMins) > 3
              ? `⚠️ ${diffLabel(lunchInDiffMins)}`
              : `✅ ${diffLabel(lunchInDiffMins)}`;

          lunchOutDiffStr =
            Math.abs(lunchOutDiffMins) > 3
              ? `⚠️ ${diffLabel(lunchOutDiffMins)}`
              : `✅ ${diffLabel(lunchOutDiffMins)}`;

          if (Math.abs(lunchInDiffMins) > 3 || Math.abs(lunchOutDiffMins) > 3) {
            lunchDiffStatus = 'REVIEW_REQUIRED';
          } else {
            lunchDiffStatus = 'OK';
          }
        }

        let activityStatus = '—';
        if (hasActivity) {
          if (activity?.shift_end) {
            activityStatus = '✅ Clock Out registered';
          } else if (activity?.shift_start) {
            activityStatus = `🟠 NO CLOCK OUT — Last interaction found in ${matchSource}. Please verify the missing Clock Out in ${matchSource}.`;
          } else {
            activityStatus = `🟠 NO CLOCK OUT — No activity records found in ${matchSource}. Please verify in ${matchSource}.`;
          }
        }

        const tcwClockOutStatus = tcwMissingClockOut
          ? '🟠 Missing Clock Out in TCW — Please verify and correct the missing Clock Out entry.'
          : '✅ OK';

        const hasInWarning = inDiff.mins !== null && Math.abs(inDiff.mins) > 3;
        const hasOutWarning = outDiff.mins !== null && Math.abs(outDiff.mins) > 3;
        const hasAnyClockData = inDiff.mins !== null || outDiff.mins !== null;

        const clockDiffStatus: 'OK' | 'REVIEW_REQUIRED' | 'NO_DATA' =
          !hasAnyClockData
            ? 'NO_DATA'
            : hasInWarning || hasOutWarning
              ? 'REVIEW_REQUIRED'
              : 'OK';

        rows.push({
          date,
          tcw_employee: tcwEmployee,
          tcw_clock_in: tcwClockIn,
          tcw_clock_out: tcwClockOut,
          tcw_clock_out_status: tcwClockOutStatus,
          tcw_hours: tcwHours,
          tcw_lunch_in: tcwLunchIn,
          tcw_lunch_out: tcwLunchOut,
          tcw_lunch_minutes: tcwLunchMinutes,
          tcw_lunch_warning: tcwLunchWarning,
          activity_employee: activityEmployee,
          activity_total_hours: activityHours,
          activity_clock_in: activityClockIn,
          in_diff: inDiff.label,
          in_diff_mins: inDiff.mins,
          activity_clock_out: activityClockOut,
          out_diff: outDiff.label,
          out_diff_mins: outDiff.mins,
          activity_status: activityStatus,
          activity_lunch_in: activityLunchIn,
          lunch_in_diff: lunchInDiffStr,
          lunch_in_diff_mins: lunchInDiffMins,
          activity_lunch_out: activityLunchOut,
          lunch_out_diff: lunchOutDiffStr,
          lunch_out_diff_mins: lunchOutDiffMins,
          activity_lunch_minutes: activityLunchMinutes,
          activity_lunch_warning: activityLunchWarning,
          match_source: matchSource,
          match_result: hasActivity ? '✅ Match found' : '⚠️ No match found',
          has_tcw_missing_clock_out: tcwMissingClockOut,
          has_activity_clock_out_warning: Boolean(hasActivity && !activity?.shift_end),
          has_no_match: !hasActivity,
          clock_diff_status: clockDiffStatus,
          lunch_diff_status: lunchDiffStatus,
        });
      }
    }

    rows.sort((a, b) => {
      if (a.date === b.date) {
        return a.tcw_employee.localeCompare(b.tcw_employee);
      }
      return a.date.localeCompare(b.date);
    });

    return rows;
  }

  async generatePayrollZip(
    work_schedule: WorkSchedule,
    start_date: string,
    end_date: string,
  ): Promise<Buffer> {
    const data = await this.getPayrollData(work_schedule, start_date, end_date);

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(0);
      page.setDefaultTimeout(0);

      const zip = new JSZip();

      for (const emp of data) {
        const pdfBuffer = await this.renderEmployeePdfBuffer(
          page,
          emp,
          work_schedule,
          start_date,
          end_date,
        );

        if (!pdfBuffer || !pdfBuffer.length) {
          continue;
        }

        const empNum = this.safeFileName(emp.employee_number);
        const fullName = this.safeFileName(`${emp.last_name}_${emp.name}`);
        const fileName = `${empNum}_${fullName}_${start_date}_${end_date}.pdf`;

        zip.file(fileName, pdfBuffer);
      }

      const filesCount = Object.keys(zip.files).length;

      if (!filesCount) {
        throw new BadRequestException('No se pudieron generar PDFs individuales para el ZIP');
      }

      const zipUint8 = await zip.generateAsync({
        type: 'uint8array',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });

      return Buffer.from(zipUint8);
    } finally {
      await browser.close();
    }
  }

  async generatePayrollPdf(
    work_schedule: WorkSchedule,
    start_date: string,
    end_date: string,
  ): Promise<Buffer> {
    const data = await this.getPayrollData(work_schedule, start_date, end_date);

    if (!Array.isArray(data) || !data.length) {
      throw new BadRequestException('No payroll data found for the selected period');
    }

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(0);
      page.setDefaultTimeout(0);

      const zip = new JSZip();

      for (const emp of data) {
        const pdfBuffer = await this.renderEmployeePdf(
          page,
          emp,
          work_schedule,
          start_date,
          end_date,
        );

        if (!pdfBuffer?.length) {
          continue;
        }

        const empNum = this.safeFileName(emp?.employee_number || 'employee');
        const fullName = this.safeFileName(
          `${emp?.last_name || ''}_${emp?.name || ''}` || 'employee',
        );

        const fileName = `${empNum}_${fullName}_${start_date}_${end_date}.pdf`;

        zip.file(fileName, pdfBuffer);
      }

      const filesCount = Object.keys(zip.files).length;

      if (!filesCount) {
        throw new InternalServerErrorException(
          'No se pudo generar ningún PDF individual para el ZIP',
        );
      }

      const zipBytes = await zip.generateAsync({
        type: 'uint8array',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });

      return Buffer.from(zipBytes);
    } finally {
      await browser.close();
    }
  }

  async getTimesheetRecordsForRange(
    start_date: string,
    end_date: string,
  ) {
    const rows = await this.timesheetRecordRepository
      .createQueryBuilder('t')
      .where('t.day_date >= :start_date', { start_date })
      .andWhere('t.day_date <= :end_date', { end_date })
      .orderBy('t.day_date', 'ASC')
      .addOrderBy('t.employee', 'ASC')
      .addOrderBy('t.time_in', 'ASC')
      .getMany();

    return rows.map((row) => ({
      tcw_employee: row.employee,
      tcw_date: String(row.day_date).slice(0, 10),
      tcw_time_in: row.time_in ?? null,
      tcw_time_out: row.time_out ?? null,
      tcw_hours: this.roundPayroll(row.hours),
      tcw_paid_break: this.roundPayroll(row.paid_break),
      tcw_unpaid_break: this.roundPayroll(row.unpaid_break),
      tcw_total_hours: this.roundPayroll(row.total_hours),
    }));
  }

  private buildTcwNameVariants(tcwName: string): string[] {
    const tokens = this.tokenizeName(tcwName);
    if (tokens.length < 2) return [this.normalizeName(tcwName)];

    const variants: string[] = [];

    variants.push(tokens.join(' '));
    variants.push([...tokens].reverse().join(' '));

    const [first, ...rest] = tokens;
    variants.push([...rest, first].join(' '));

    const last = tokens[tokens.length - 1];
    const withoutLast = tokens.slice(0, -1);
    variants.push([last, ...withoutLast].join(' '));

    return [...new Set(variants)];
  }

  private matchScoreDetail(tcwName: string, activityName: string): number {
    const variants = this.buildTcwNameVariants(tcwName);
    const actTokens = this.tokenizeName(activityName);
    let best = 0;

    for (const variant of variants) {
      const varTokens = this.tokenizeName(variant);
      const matches = varTokens.filter(t => actTokens.includes(t)).length;
      const score = matches / Math.min(varTokens.length, actTokens.length);
      if (score > best) best = score;
    }

    return best;
  }

  /**
   * POST /activity_report/clock-events de vout-api es el endpoint correcto
   * para consumo server-to-server (sin auth — a diferencia de
   * /activity_report/clock-report/data, que exige JWT de sesión de usuario
   * y por eso siempre devolvía 401 acá). Confirmado en el código fuente de
   * vout-api: src/activity-report/activity-clock-events.controller.ts.
   *
   * Devuelve EVENTOS crudos por día ({date, events: [{type, status,
   * started_at, ended_at, employee_number, employee_name,
   * employee_last_name, ...}]}), no un resumen diario ya armado como ONE.
   * Esta función los agrupa por (fecha, empleado) y arma una fila con el
   * mismo shape que ya espera buildActivityIndexDetail/
   * buildClockComparisonDetailRows (employee_name, date, clock_in,
   * clock_out, lunch_start, lunch_end), para no tener que tocar esa lógica.
   */
  private buildVoutRowsFromClockEvents(dateGroups: any[]): any[] {
    // started_at/ended_at vienen en ISO con el offset de Chicago ya
    // embebido (confirmado en el DTO de vout-api) — se extrae el HH:mm:ss
    // directo del string, sin reinterpretar zona horaria.
    const isoToHHMMSS = (iso: string | null | undefined): string | null => {
      if (!iso) return null;
      const m = String(iso).match(/T(\d{2}:\d{2}:\d{2})/);
      return m ? m[1] : null;
    };

    const rows: any[] = [];
    for (const group of dateGroups ?? []) {
      const date = String(group?.date ?? '').slice(0, 10);
      if (!date) continue;

      const byEmployee = new Map<string, any[]>();
      for (const ev of group?.events ?? []) {
        const key = `${ev.employee_number ?? ''}__${ev.employee_name ?? ''}__${ev.employee_last_name ?? ''}`;
        if (!byEmployee.has(key)) byEmployee.set(key, []);
        byEmployee.get(key)!.push(ev);
      }

      for (const [key, events] of byEmployee) {
        const [employee_number, employee_name, employee_last_name] = key.split('__');

        // Modelo general: se ordena TODO el timeline del día y se separa
        // en "primer clock_in real" / "último clock_out real" (delimitan
        // el día) y todo lo de EN MEDIO son candidatos a break/lunch —
        // puede haber más de uno (ej. lunch + otra pausa corta), no solo
        // el primer par. isDeparture/isArrival cubren tanto clock_out /
        // clock_in "de sobra" como el evento explícito type:'lunch'
        // (distinguido por status: 'out' = salida, 'in' = regreso —
        // confirmado con datos reales que status importa más que
        // started_at/ended_at, que a veces vienen incompletos).
        // FIX 2026-08-25: datos crudos reales de VOUT (ver debug_vout_diagnostic.json,
        // commit e3f5ff5) muestran el lunch 'in' ANTES que el 'out' (ej. in=14:00,
        // out=15:00, duration=1h en el 'out') — para type:'lunch', status:'in' es la
        // SALIDA a lunch (mas temprano) y status:'out' es el REGRESO (mas tarde);
        // al reves de como se lee clock_in/clock_out. Pendiente confirmar con datos
        // reales de produccion (esta muestra es de un empleado de prueba).
        const isDeparture = (e: any) => e.type === 'clock_out' || (e.type === 'lunch' && e.status === 'in');
        const isArrival = (e: any) => e.type === 'clock_in' || (e.type === 'lunch' && e.status === 'out');

        // FIX 2026-08-25 (2): eventos espurios (doble-toque en el checador)
        // ensucian el dia antes de calcular apertura/cierre y breaks — un
        // par in/out de segundos no es un evento real (visto en produccion:
        // clock_in+clock_out a 5s de distancia, y un "lunch" de 1s). Para
        // type:'lunch' VOUT ya manda 'duration' en el evento del par — se usa
        // ese dato directo en vez de inferir. Para clock_in/clock_out (que no
        // vienen pareados por id) se descarta un clock_in seguido de un
        // clock_out sin nada real en medio si el hueco es menor al minimo.
        const MIN_VALID_SECONDS = 120; // 2 min

        const durationToSeconds = (d: string | null | undefined): number | null => {
          const m = String(d ?? '').match(/^(\d+):(\d{2}):(\d{2})$/);
          if (!m) return null;
          return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        };

        const rawSorted = [...events].sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));

        const noisyLunchIds = new Set<string>();
        for (const ev of rawSorted) {
          if (ev.type !== 'lunch') continue;
          const secs = durationToSeconds(ev.duration);
          if (secs !== null && secs < MIN_VALID_SECONDS) {
            noisyLunchIds.add(String(ev.id).replace(/_in$|_out$/, ''));
          }
        }

        let allSorted = rawSorted.filter(ev => {
          if (ev.type !== 'lunch') return true;
          return !noisyLunchIds.has(String(ev.id).replace(/_in$|_out$/, ''));
        });

        const clockNoise = new Set<any>();
        for (let i = 0; i < allSorted.length; i++) {
          const e = allSorted[i];
          if (e.type !== 'clock_in') continue;
          const next: any = allSorted[i + 1];
          if (next?.type === 'clock_out') {
            const gapSec = (new Date(next.started_at).getTime() - new Date(e.started_at).getTime()) / 1000;
            if (gapSec >= 0 && gapSec < MIN_VALID_SECONDS) {
              clockNoise.add(e);
              clockNoise.add(next);
            }
          }
        }
        allSorted = allSorted.filter(e => !clockNoise.has(e));

        // FIX 2026-08-25 (5): el modelo anterior (primer clock_in / ultimo
        // clock_out del dia + "breaks" del medio emparejados por indice)
        // no distinguia cuantos periodos reales tenia el dia ni respetaba
        // el orden cuando un lunch caia dentro de lo que el TCW ve como un
        // solo periodo -- terminaba pintando el clock_out del dia donde no
        // iba. Ahora se camina el timeline UNA sola vez y se arman
        // "segmentos" en orden cronologico real (clock in, go lunch, back
        // lunch, clock out, ...): cada arrival (clock_in / back lunch)
        // ABRE un segmento, cada departure (clock_out / go lunch) lo
        // CIERRA. Si un segmento se queda sin cerrar ("sin clock out") o
        // sin abrir (dato raro), ese lado queda en null en vez de
        // inventarse una hora. buildClockComparisonDetailRows reparte
        // estos segmentos entre los periodos del TCW en este mismo orden.
        const labelFor = (e: any): string | null => {
          if (e.type === 'clock_in') return 'clock in';
          if (e.type === 'clock_out') return 'clock out';
          if (e.type === 'lunch') return e.status === 'in' ? 'go lunch' : 'back lunch';
          return null;
        };

        const segments: Array<{ in_time: string | null; in_label: string | null; out_time: string | null; out_label: string | null }> = [];
        let pendingIn: any = null;
        for (const e of allSorted) {
          if (isArrival(e)) {
            if (pendingIn) {
              // Dos arrivals seguidas sin un departure en medio — no
              // debería pasar con datos válidos; se cierra la pendiente
              // sin "out" en vez de perder el evento.
              segments.push({ in_time: isoToHHMMSS(pendingIn.started_at), in_label: labelFor(pendingIn), out_time: null, out_label: null });
            }
            pendingIn = e;
          } else if (isDeparture(e)) {
            if (pendingIn) {
              segments.push({ in_time: isoToHHMMSS(pendingIn.started_at), in_label: labelFor(pendingIn), out_time: isoToHHMMSS(e.started_at), out_label: labelFor(e) });
              pendingIn = null;
            } else {
              segments.push({ in_time: null, in_label: null, out_time: isoToHHMMSS(e.started_at), out_label: labelFor(e) });
            }
          }
        }
        if (pendingIn) {
          segments.push({ in_time: isoToHHMMSS(pendingIn.started_at), in_label: labelFor(pendingIn), out_time: null, out_label: null });
        }

        rows.push({
          date,
          employee_number,
          employee_name: `${employee_name} ${employee_last_name}`.trim(),
          // Compat: primer/último segmento como clock_in/clock_out "planos"
          // para quien siga leyendo esos dos campos sueltos.
          clock_in: segments[0]?.in_time ?? null,
          clock_out: segments[segments.length - 1]?.out_time ?? null,
          segments,
        });
      }
    }
    return rows;
  }

  private buildActivityIndexDetail(rows: any[]) {
    // ONE y VOUT no siempre usan los mismos nombres de campo (confirmado por
    // upsertActivityRow, línea ~3829, que ya maneja este caso con pickFirst).
    // Leer solo row.employee_name/row.date acá descartaba TODAS las filas de
    // VOUT en silencio si su API usa otro nombre — el índice quedaba vacío y
    // nunca matcheaba, sin ningún error visible.
    const index = new Map<string, Map<string, any[]>>();
    for (const row of rows) {
      const rawName = this.pickFirst<string>(row, ['employee_name', 'full_name', 'employee', 'name']);
      const rawDate = this.pickFirst<string>(row, ['date', 'day_date', 'work_date']);
      const n = this.normalizeName(rawName ?? '');
      const date = String(rawDate ?? '').slice(0, 10);
      if (!n || !date) continue;
      if (!index.has(n)) index.set(n, new Map());
      const dateMap = index.get(n)!;
      if (!dateMap.has(date)) dateMap.set(date, []);
      dateMap.get(date)!.push(row);
    }
    return index;
  }

  private findActivityRowsDetail(
    index: Map<string, Map<string, any[]>>,
    tcwName: string,
    date: string,
  ): any[] {
    let bestKey = '';
    let bestScore = 0;

    for (const [n] of index) {
      const s = this.matchScoreDetail(tcwName, n);
      if (s > bestScore) { bestScore = s; bestKey = n; }
    }

    console.log(`🔍 Match for "${tcwName}" on ${date}: bestKey="${bestKey}" score=${bestScore}`);

    if (bestKey && bestScore >= 0.75) {
      return index.get(bestKey)?.get(date) ?? [];
    }
    return [];
  }


  async getClockComparisonDetail(
    start_date: string,
    end_date: string,
    employees?: string[],
  ) {
    const tcwRows = await this.timesheetRepository
      .createQueryBuilder('t')
      .where('t.day_date >= :start_date::date', { start_date })
      .andWhere('t.day_date <= :end_date::date', { end_date })
      .orderBy('t.day_date', 'ASC')
      .addOrderBy('t.employee', 'ASC')
      .getMany();

    const filteredTcwRows = employees?.length
      ? tcwRows.filter(row =>
        employees.some(emp =>
          this.matchScoreDetail(row.employee, emp) >= 0.75,
        ),
      )
      : tcwRows;

    console.log('=== TCW SAMPLE ===');
    console.log(JSON.stringify(filteredTcwRows.slice(0, 3), null, 2));

    let activityOneData: any[] = [];
    try {
      const baseUrl = process.env.ACTIVITY_REPORT_ONE_API;
      const url = `${baseUrl}/new-activity/clock-report/data`;
      console.log(`🔵 [Activity ONE] POST ${url}`);
      const { data } = await axios.post(
        url,
        { start_date, end_date },
        { timeout: 15_000, headers: this.getActivityOneAuthHeaders() },
      );
      activityOneData = data?.data ?? [];
      console.log(`🔵 [Activity ONE] OK -> ${activityOneData.length} registros`);
      console.log('=== ACTIVITY ONE SAMPLE ===');
      console.log(JSON.stringify(activityOneData.slice(0, 3), null, 2));
    } catch (error) {
      console.error(
        `🔴 [Activity ONE] FALLÓ -> status=${error.response?.status ?? 'sin respuesta'} | mensaje="${error.message}"`,
      );
    }

    let activityVoutData: any[] = [];
    try {
      const baseUrl = process.env.VOUT_API;
      const { data } = await axios.post(
        `${baseUrl}/activity_report/clock-report/data`,
        { start_date, end_date },
        { timeout: 15_000 },
      );
      activityVoutData = data?.data ?? [];
      console.log('=== ACTIVITY VOUT SAMPLE ===');
      console.log(JSON.stringify(activityVoutData.slice(0, 3), null, 2));
    } catch (error) {
      console.error('⚠️ Activity VOUT clock-report/data failed:', error.message);
    }

    const oneIndex = this.buildActivityIndexDetail(activityOneData);
    const voutIndex = this.buildActivityIndexDetail(activityVoutData);

    const toHHMMSS = (value: string | null | undefined): string | null => {
      if (!value) return null;
      const raw = String(value).trim();
      if (!raw || raw === '0' || raw.toLowerCase() === 'null') return null;
      if (raw.toLowerCase().includes('no clock') || raw.toLowerCase().includes('no lunch')) return null;

      const m24s = raw.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
      if (m24s) return `${m24s[1].padStart(2, '0')}:${m24s[2]}:${m24s[3]}`;

      const m24 = raw.match(/^(\d{1,2}):(\d{2})$/);
      if (m24) return `${m24[1].padStart(2, '0')}:${m24[2]}:00`;

      const m12 = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
      if (m12) {
        let h = parseInt(m12[1]);
        const min = m12[2];
        const sec = m12[3] ?? '00';
        const mer = m12[4].toUpperCase();
        if (mer === 'PM' && h !== 12) h += 12;
        if (mer === 'AM' && h === 12) h = 0;
        return `${h.toString().padStart(2, '0')}:${min}:${sec}`;
      }

      return null;
    };

    const diffHours = (inTime: string | null, outTime: string | null): number => {
      const inMin = this.timeToMinutes(inTime);
      const outMin = this.timeToMinutes(outTime);
      if (inMin === null || outMin === null) return 0;
      let diff = outMin - inMin;
      if (diff < 0) diff += 24 * 60;
      return this.round2(diff / 60);
    };

    const minutesDiff = (a: string | null, b: string | null): number | null => {
      const aMin = this.timeToMinutes(a);
      const bMin = this.timeToMinutes(b);
      if (aMin === null || bMin === null) return null;
      return Math.abs(aMin - bMin);
    };

    const tcwGrouped = new Map<string, {
      employee: string;
      date: string;
      intervals: typeof filteredTcwRows;
    }>();

    for (const row of filteredTcwRows) {
      const date = String(row.day_date).slice(0, 10);
      const key = `${row.employee}__${date}`;
      if (!tcwGrouped.has(key)) {
        tcwGrouped.set(key, { employee: row.employee, date, intervals: [] });
      }
      tcwGrouped.get(key)!.intervals.push(row);
    }

    type DetailRow = {
      tcw_employee: string;
      tcw_date: string;
      tcw_time_in: string | null;
      tcw_time_out: string | null;
      tcw_hours: number;
      tcw_paid_break: number;
      tcw_unpaid_break: number;
      tcw_total_hours: number;
      activity_in_event: string | null;
      activity_out_event: string | null;
      activity_in_time: string | null;
      activity_out_time: string | null;
      activity_worked_hours: number;
      activity_source: string | null;
      difference_hours: number;
      status: 'fine' | 'error';
    };

    const result: DetailRow[] = [];

    for (const [, group] of tcwGrouped) {
      const { employee, date, intervals } = group;

      intervals.sort((a, b) => {
        const aMin = this.timeToMinutes(toHHMMSS(a.time_in));
        const bMin = this.timeToMinutes(toHHMMSS(b.time_in));
        if (aMin === null && bMin === null) return 0;
        if (aMin === null) return 1;
        if (bMin === null) return -1;
        return aMin - bMin;
      });

      const voutRows = this.findActivityRowsDetail(voutIndex, employee, date);
      const oneRows = this.findActivityRowsDetail(oneIndex, employee, date);
      const activityRows = voutRows.length ? voutRows : oneRows;
      const activitySource = voutRows.length
        ? 'Activity VOUT'
        : oneRows.length
          ? 'Activity ONE'
          : null;

      console.log(`📋 Employee: "${employee}" | Date: ${date} | VOUT rows: ${voutRows.length} | ONE rows: ${oneRows.length}`);

      const actClockIn = toHHMMSS(
        activityRows[0]?.clock_in ?? activityRows[0]?.time_in ?? null,
      );
      const actLunchIn = toHHMMSS(
        activityRows[0]?.lunch_in ?? activityRows[0]?.lunch_start ?? null,
      );
      const actLunchOut = toHHMMSS(
        activityRows[0]?.lunch_out ?? activityRows[0]?.lunch_end ?? null,
      );
      const actClockOut = toHHMMSS(
        activityRows[activityRows.length - 1]?.clock_out ??
        activityRows[activityRows.length - 1]?.time_out ??
        null,
      );

      console.log(`  actClockIn=${actClockIn} | actLunchIn=${actLunchIn} | actLunchOut=${actLunchOut} | actClockOut=${actClockOut}`);

      const tcwTotalHours = this.round2(Number(intervals[0]?.total_hours ?? 0));

      let lunchOutIntervalIndex: number | null = null;
      let lunchInIntervalIndex: number | null = null;

      if (actLunchIn && actLunchOut) {
        for (let i = 0; i < intervals.length; i++) {
          const tcwOut = toHHMMSS(intervals[i].time_out);
          const tcwIn = toHHMMSS(intervals[i].time_in);

          const diffOut = minutesDiff(tcwOut, actLunchIn);
          if (diffOut !== null && diffOut <= 5 && lunchOutIntervalIndex === null) {
            lunchOutIntervalIndex = i;
          }

          const diffIn = minutesDiff(tcwIn, actLunchOut);
          if (diffIn !== null && diffIn <= 5 && lunchInIntervalIndex === null) {
            lunchInIntervalIndex = i;
          }
        }
      }

      console.log(`  lunchOutIntervalIndex=${lunchOutIntervalIndex} | lunchInIntervalIndex=${lunchInIntervalIndex}`);

      const lastIntervalIndex = intervals.length - 1;

      for (let i = 0; i < intervals.length; i++) {
        const interval = intervals[i];
        const tcwIn = toHHMMSS(interval.time_in);
        const tcwOut = toHHMMSS(interval.time_out);
        const tcwWorked = Number(interval.hours ?? 0); // precisión completa desde la BD

        let actInEvent: string | null = null;
        let actOutEvent: string | null = null;
        let actInTime: string | null = null;
        let actOutTime: string | null = null;

        if (i === 0) {
          actInEvent = 'in';
          actInTime = actClockIn;
          if (lunchOutIntervalIndex === 0) {
            actOutEvent = 'out for lunch';
            actOutTime = actLunchIn;
          } else if (i === lastIntervalIndex) {
            actOutEvent = 'out';
            actOutTime = actClockOut;
          } else {
            actOutEvent = null;
            actOutTime = null;
          }
        } else if (i === lunchInIntervalIndex) {
          actInEvent = 'back from lunch';
          actInTime = actLunchOut;
          if (lunchOutIntervalIndex === i) {
            actOutEvent = 'out for lunch';
            actOutTime = actLunchIn;
          } else if (i === lastIntervalIndex) {
            actOutEvent = 'out';
            actOutTime = actClockOut;
          } else {
            actOutEvent = null;
            actOutTime = null;
          }
        } else if (i === lastIntervalIndex) {
          actInEvent = null;
          actOutEvent = 'out';
          actInTime = null;
          actOutTime = actClockOut;
        } else {
          actInEvent = null;
          actOutEvent = null;
          actInTime = null;
          actOutTime = null;
        }

        const actWorked = diffHours(actInTime, actOutTime);
        const differenceHours = this.round2(tcwWorked - actWorked);
        const hasActivity = actInTime !== null || actOutTime !== null;
        const status: 'fine' | 'error' =
          !hasActivity || Math.abs(differenceHours) > 0.08 ? 'error' : 'fine';

        result.push({
          tcw_employee: employee,
          tcw_date: date,
          tcw_time_in: tcwIn,
          tcw_time_out: tcwOut,
          tcw_hours: tcwWorked,
          tcw_paid_break: this.round2(Number(interval.paid_break ?? 0)),
          tcw_unpaid_break: this.round2(Number(interval.unpaid_break ?? 0)),
          tcw_total_hours: tcwTotalHours,
          activity_in_event: actInEvent,
          activity_out_event: actOutEvent,
          activity_in_time: actInTime,
          activity_out_time: actOutTime,
          activity_worked_hours: actWorked,
          activity_source: activitySource,
          difference_hours: differenceHours,
          status,
        });
      }
    }

    result.sort((a, b) => {
      if (a.tcw_date === b.tcw_date) {
        if (a.tcw_employee === b.tcw_employee) {
          const aMin = this.timeToMinutes(a.tcw_time_in);
          const bMin = this.timeToMinutes(b.tcw_time_in);
          if (aMin === null && bMin === null) return 0;
          if (aMin === null) return 1;
          if (bMin === null) return -1;
          return aMin - bMin;
        }
        return a.tcw_employee.localeCompare(b.tcw_employee);
      }
      return a.tcw_date.localeCompare(b.tcw_date);
    });

    return result;
  }

  async exportClockComparisonDetailExcel(
    start_date: string,
    end_date: string,
    employees?: string[],
  ): Promise<Buffer> {
    const data = await this.getClockComparisonDetail(start_date, end_date, employees);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Nova ONE';
    wb.created = new Date();

    const ws = wb.addWorksheet('Clock Comparison Detail', {
      properties: { tabColor: { argb: 'FF1A2C4E' } },
    });

    const columns = [
      { header: 'Employee', key: 'tcw_employee', width: 28 },
      { header: 'Date', key: 'tcw_date', width: 14 },
      { header: 'TCW — Time In', key: 'tcw_time_in', width: 16 },
      { header: 'TCW — Time Out', key: 'tcw_time_out', width: 16 },
      { header: 'TCW — Hours', key: 'tcw_hours', width: 14 },
      { header: 'Activity — In Time', key: 'activity_in_time', width: 18 },
      { header: 'Activity — Out Time', key: 'activity_out_time', width: 18 },
      { header: 'Activity — Worked Hrs', key: 'activity_worked_hours', width: 20 },
      { header: 'Activity — Source', key: 'activity_source', width: 18 },
      { header: 'Difference Hours', key: 'difference_hours', width: 18 },
      { header: 'Status', key: 'status', width: 12 },
      { header: 'Time Break', key: 'time_break', width: 14 },
    ];

    ws.columns = columns;

    // Header styling
    const headerRow = ws.getRow(1);
    headerRow.height = 28;

    const tcwHeaderColor = 'FF1A2C4E';
    const actHeaderColor = 'FF1565C0';
    const metaHeaderColor = 'FF37474F';

    const headerColors: Record<number, string> = {
      1: tcwHeaderColor, 2: tcwHeaderColor,
      3: tcwHeaderColor, 4: tcwHeaderColor, 5: tcwHeaderColor,
      6: actHeaderColor, 7: actHeaderColor, 8: actHeaderColor, 9: actHeaderColor,
      10: metaHeaderColor, 11: metaHeaderColor, 12: metaHeaderColor,
    };

    for (let c = 1; c <= columns.length; c++) {
      const cell = headerRow.getCell(c);
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10, name: 'Arial' };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: headerColors[c] ?? tcwHeaderColor } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } },
      };
    }

    // Track employee grouping
    let currentEmployee = '';
    const ERROR_BG = 'FFFDE8E8';
    const ERROR_TEXT = 'FFC0392B';
    const FINE_TEXT = 'FF27AE60';
    const BORDER_COLOR = 'FFAAB4C8';
    const DIVIDER_COLOR = 'FF1A2C4E';

    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const nextRow = data[i + 1];
      const isLastRowOfEmployee = !nextRow || nextRow.tcw_employee !== row.tcw_employee;

      if (row.tcw_employee !== currentEmployee) {
        currentEmployee = row.tcw_employee;
      }

      const isError = row.status === 'error';
      const bgColor = isError ? ERROR_BG : 'FFFFFFFF';

      const excelRow = ws.addRow({
        tcw_employee: row.tcw_employee,
        tcw_date: row.tcw_date,
        tcw_time_in: row.tcw_time_in ?? '—',
        tcw_time_out: row.tcw_time_out ?? '—',
        tcw_hours: row.tcw_hours,
        activity_in_time: row.activity_in_time ?? '—',
        activity_out_time: row.activity_out_time ?? '—',
        activity_worked_hours: row.activity_worked_hours,
        activity_source: row.activity_source ?? '—',
        difference_hours: row.difference_hours,
        status: row.status.toUpperCase(),
        time_break: (Number(row.tcw_paid_break ?? 0) > 0 || Number(row.tcw_unpaid_break ?? 0) > 0) ? 'SI' : 'NO',
      });

      excelRow.height = 22;

      for (let c = 1; c <= columns.length; c++) {
        const cell = excelRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgColor } };
        cell.font = {
          name: 'Arial',
          size: 9.5,
          color: { argb: 'FF1A2C4E' },
          bold: c === 1 || c === 11,
        };
        cell.alignment = { vertical: 'middle', horizontal: c >= 3 ? 'center' : 'left' };
        cell.border = {
          top: { style: 'thin', color: { argb: BORDER_COLOR } },
          left: { style: 'thin', color: { argb: BORDER_COLOR } },
          bottom: isLastRowOfEmployee
            ? { style: 'medium', color: { argb: DIVIDER_COLOR } }
            : { style: 'thin', color: { argb: BORDER_COLOR } },
          right: { style: 'thin', color: { argb: BORDER_COLOR } },
        };
      }

      // Status cell special formatting
      const statusCell = excelRow.getCell(11);
      if (isError) {
        statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEF4444' } };
        statusCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9.5, name: 'Arial' };
      } else {
        statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10B981' } };
        statusCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9.5, name: 'Arial' };
      }

      // Difference hours coloring
      const diffCell = excelRow.getCell(10);
      const diff = Number(row.difference_hours ?? 0);
      if (Math.abs(diff) > 0.08) {
        diffCell.font = { bold: true, color: { argb: 'FF1A2C4E' }, size: 9.5, name: 'Arial' };
      } else {
        diffCell.font = { color: { argb: 'FF1A2C4E' }, size: 9.5, name: 'Arial' };
      }

      // Time Break cell special formatting
      const hasBreak = Number(row.tcw_paid_break ?? 0) > 0 || Number(row.tcw_unpaid_break ?? 0) > 0;
      const timeBreakCell = excelRow.getCell(12);
      timeBreakCell.fill = {
        type: 'pattern', pattern: 'solid',
        fgColor: { argb: hasBreak ? 'FFFFF3CD' : 'FFFFFFFF' },
      };
      timeBreakCell.font = { bold: true, color: { argb: hasBreak ? 'FF856404' : 'FF6B7280' }, size: 9.5, name: 'Arial' };
    }

    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  // ====================================================================
  // Clock Comparison Detail — variante sobre `payroll_timesheet_records`
  // ====================================================================
  //
  // getClockComparisonDetail()/exportClockComparisonDetailExcel() (arriba)
  // leen de `payroll_timesheets` (Timesheet), que desde que ese import
  // consolida cada día en UNA sola fila (time_in más temprano, time_out
  // más tardío, lunch inventado solo del 1er/2do turno) ya no sirve para
  // este análisis: esta feature necesita los turnos reales del día para
  // reconstruir go-lunch / back-lunch por período.
  //
  // Estas nuevas funciones hacen exactamente el mismo análisis (mismo
  // fan-out Activity ONE + VOUT, mismo criterio FINE/ERROR) pero leyendo
  // de `payroll_timesheet_records` (TimesheetRecord), la tabla que
  // reutilizamos para "In/Out Auditoría" y que guarda cada línea del CSV
  // tal cual, sin consolidar.
  // ====================================================================

  private buildClockComparisonDetailRows(
    tcwRows: Array<{
      id: string;
      employee: string;
      day_date: string;
      time_in: string | null;
      time_out: string | null;
      hours: number;
      paid_break: number;
      unpaid_break: number;
      total_hours: number;
    }>,
    oneIndex: Map<string, Map<string, any[]>>,
    voutIndex: Map<string, Map<string, any[]>>,
  ) {
    const toHHMMSS = (value: string | null | undefined): string | null => {
      if (!value) return null;
      const raw = String(value).trim();
      if (!raw || raw === '0' || raw.toLowerCase() === 'null') return null;
      if (raw.toLowerCase().includes('no clock') || raw.toLowerCase().includes('no lunch')) return null;

      const m24s = raw.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
      if (m24s) return `${m24s[1].padStart(2, '0')}:${m24s[2]}:${m24s[3]}`;

      const m24 = raw.match(/^(\d{1,2}):(\d{2})$/);
      if (m24) return `${m24[1].padStart(2, '0')}:${m24[2]}:00`;

      const m12 = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
      if (m12) {
        let h = parseInt(m12[1]);
        const min = m12[2];
        const sec = m12[3] ?? '00';
        const mer = m12[4].toUpperCase();
        if (mer === 'PM' && h !== 12) h += 12;
        if (mer === 'AM' && h === 12) h = 0;
        return `${h.toString().padStart(2, '0')}:${min}:${sec}`;
      }

      return null;
    };

    const diffHours = (inTime: string | null, outTime: string | null): number => {
      const inMin = this.timeToMinutes(inTime);
      const outMin = this.timeToMinutes(outTime);
      if (inMin === null || outMin === null) return 0;
      let diff = outMin - inMin;
      if (diff < 0) diff += 24 * 60;
      return this.round2(diff / 60);
    };

    const minutesDiff = (a: string | null, b: string | null): number | null => {
      const aMin = this.timeToMinutes(a);
      const bMin = this.timeToMinutes(b);
      if (aMin === null || bMin === null) return null;
      return Math.abs(aMin - bMin);
    };

    const tcwGrouped = new Map<string, {
      employee: string;
      date: string;
      intervals: typeof tcwRows;
    }>();

    for (const row of tcwRows) {
      const date = String(row.day_date).slice(0, 10);
      const key = `${row.employee}__${date}`;
      if (!tcwGrouped.has(key)) {
        tcwGrouped.set(key, { employee: row.employee, date, intervals: [] });
      }
      tcwGrouped.get(key)!.intervals.push(row);
    }

    type DetailRow = {
      // id del registro TCW (payroll_timesheet_records) al que pertenece la fila.
      // Un mismo registro puede repartirse en varias filas (varios segmentos de
      // Activity), así que se repite en todas — lo usa In/Out Auditoría para
      // editar/borrar el TCW real.
      tcw_record_id: string;
      tcw_employee: string;
      tcw_date: string;
      tcw_time_in: string | null;
      tcw_time_out: string | null;
      tcw_hours: number;
      // Horas del periodo sin redondear (Out − In); solo para sumar totales.
      tcw_hours_exact: number;
      tcw_paid_break: number;
      tcw_unpaid_break: number;
      tcw_total_hours: number;
      activity_in_event: string | null;
      activity_out_event: string | null;
      activity_in_time: string | null;
      activity_out_time: string | null;
      activity_worked_hours: number | null;
      activity_source: string | null;
      difference_hours: number | null;
      status: 'fine' | 'error';
    };

    const result: DetailRow[] = [];

    for (const [, group] of tcwGrouped) {
      const { employee, date, intervals } = group;

      intervals.sort((a, b) => {
        const aMin = this.timeToMinutes(toHHMMSS(a.time_in));
        const bMin = this.timeToMinutes(toHHMMSS(b.time_in));
        if (aMin === null && bMin === null) return 0;
        if (aMin === null) return 1;
        if (bMin === null) return -1;
        return aMin - bMin;
      });

      const voutRows = this.findActivityRowsDetail(voutIndex, employee, date);
      const oneRows = this.findActivityRowsDetail(oneIndex, employee, date);
      // Prioridad: Activity ONE primero, VOUT solo como fallback si ONE no
      // tiene datos para ese empleado/día.
      const activityRows = oneRows.length ? oneRows : voutRows;
      const activitySource = oneRows.length
        ? 'Activity ONE'
        : voutRows.length
          ? 'Activity VOUT'
          : null;

      console.log(`🔎 [detail-records] ${employee} | ${date} | ONE rows: ${oneRows.length} | VOUT rows: ${voutRows.length} | source usado: ${activitySource ?? 'NINGUNO'}`);

      // Mismos alias por proveedor que ya usa upsertActivityRow (línea ~3855)
      // para clock_in/out — ONE y VOUT no nombran los campos igual.
      const tcwTotalHours = this.round2(Number(intervals[0]?.total_hours ?? 0));

      // Segmentos de Activity para este día: cada uno ya viene ordenado
      // cronológicamente con su propio par in/out (ver
      // buildVoutRowsFromClockEvents). ONE no expone .segments (solo
      // maneja un lunch por día, siempre real) — se sintetiza el mismo
      // shape aquí a partir de sus campos planos.
      const activitySegments: Array<{ in_time: string | null; in_label: string | null; out_time: string | null; out_label: string | null }> = [];
      for (const row of activityRows) {
        if (Array.isArray(row?.segments)) {
          activitySegments.push(...row.segments);
          continue;
        }
        const clockIn = toHHMMSS(this.pickFirst<string>(row, ['clock_in', 'time_in', 'in', 'shift_start']));
        const clockOut = toHHMMSS(this.pickFirst<string>(row, ['clock_out', 'time_out', 'out', 'shift_end']));
        const lunchIn = toHHMMSS(this.pickFirst<string>(row, ['lunch_in', 'lunch_start']));
        const lunchOut = toHHMMSS(this.pickFirst<string>(row, ['lunch_out', 'lunch_end']));
        if (lunchIn || lunchOut) {
          activitySegments.push({ in_time: clockIn, in_label: clockIn ? 'clock in' : null, out_time: lunchIn, out_label: lunchIn ? 'go lunch' : null });
          activitySegments.push({ in_time: lunchOut, in_label: lunchOut ? 'back lunch' : null, out_time: clockOut, out_label: clockOut ? 'clock out' : null });
        } else {
          activitySegments.push({ in_time: clockIn, in_label: clockIn ? 'clock in' : null, out_time: clockOut, out_label: clockOut ? 'clock out' : null });
        }
      }

      // FIX 2026-08-26 (9): el fix (6) asignaba el SEGMENTO COMPLETO a un
      // periodo del TCW usando solo su lado "in" (o "out" si "in" faltaba).
      // Eso falla cuando un segmento entra cerca de un periodo pero su
      // salida está mucho más cerca de OTRO periodo (p.ej. un clock_in que
      // cruza el hueco administrativo entre 2 periodos del TCW sin ningún
      // evento de Activity justo en el hueco: el "in" pertenece al periodo
      // de antes, el "out" al de después, y ya no son el mismo periodo).
      // Ahora el lado "in" y el lado "out" de CADA segmento se asignan de
      // forma INDEPENDIENTE — cada uno a su periodo más cercano por su
      // propia hora — y luego, periodo por periodo, los eventos in/out que
      // cayeron ahí se vuelven a emparejar en orden cronológico. Así un
      // segmento que cruza un hueco queda partido en 2 medias filas (una
      // por periodo), en vez de pegarse entero al periodo equivocado.
      const intervalTimeIns = intervals.map((iv) => toHHMMSS(iv.time_in));
      const intervalTimeOuts = intervals.map((iv) => toHHMMSS(iv.time_out));

      type ActEvent = { time: string; label: string | null; kind: 'in' | 'out' };
      const inEvents: ActEvent[] = activitySegments
        .filter((s) => s.in_time)
        .map((s) => ({ time: s.in_time as string, label: s.in_label, kind: 'in' as const }));
      const outEvents: ActEvent[] = activitySegments
        .filter((s) => s.out_time)
        .map((s) => ({ time: s.out_time as string, label: s.out_label, kind: 'out' as const }));

      // Misma mecánica de asignación monótona por cercanía del fix (6),
      // reutilizada para las 2 listas (in y out) por separado.
      const bucketByNearest = (events: ActEvent[], targets: (string | null)[]): ActEvent[][] => {
        const buckets: ActEvent[][] = targets.map(() => []);
        let runningIdx = 0;
        for (const ev of events) {
          let bestIdx = runningIdx;
          let bestDist = minutesDiff(ev.time, targets[runningIdx]) ?? Infinity;
          for (let j = runningIdx + 1; j < targets.length; j++) {
            const d = minutesDiff(ev.time, targets[j]) ?? Infinity;
            if (d <= bestDist) { bestDist = d; bestIdx = j; }
          }
          buckets[bestIdx].push(ev);
          runningIdx = bestIdx;
        }
        return buckets;
      };

      const inBuckets = bucketByNearest(inEvents, intervalTimeIns);
      const outBuckets = bucketByNearest(outEvents, intervalTimeOuts);

      // Dentro de cada periodo, los eventos in/out ya asignados se
      // vuelven a emparejar cronológicamente (mismo patrón pendingIn con
      // el que buildVoutRowsFromClockEvents arma los segmentos originales)
      // para producir las filas reales de ese periodo.
      type ActRow = { in_time: string | null; in_label: string | null; out_time: string | null; out_label: string | null };
      const pairEvents = (events: ActEvent[]): ActRow[] => {
        const merged = [...events].sort((a, b) => (this.timeToMinutes(a.time) ?? 0) - (this.timeToMinutes(b.time) ?? 0));
        const paired: ActRow[] = [];
        let pendingIn: ActEvent | null = null;
        for (const ev of merged) {
          if (ev.kind === 'in') {
            if (pendingIn) paired.push({ in_time: pendingIn.time, in_label: pendingIn.label, out_time: null, out_label: null });
            pendingIn = ev;
          } else if (pendingIn) {
            paired.push({ in_time: pendingIn.time, in_label: pendingIn.label, out_time: ev.time, out_label: ev.label });
            pendingIn = null;
          } else {
            paired.push({ in_time: null, in_label: null, out_time: ev.time, out_label: ev.label });
          }
        }
        if (pendingIn) paired.push({ in_time: pendingIn.time, in_label: pendingIn.label, out_time: null, out_label: null });
        return paired;
      };

      const rowsByInterval: ActRow[][] = intervals.map((_, i) => pairEvents([...inBuckets[i], ...outBuckets[i]]));

      for (let i = 0; i < intervals.length; i++) {
        const interval = intervals[i];
        const tcwIn = toHHMMSS(interval.time_in);
        const tcwOut = toHHMMSS(interval.time_out);
        const tcwWorked = Number(interval.hours ?? 0);

        // Horas EXACTAS del periodo (Out − In en minutos). `hours` en BD viene
        // redondeado a 2 decimales por periodo, y sumar esos redondeos se desvía
        // del "Total Hours" de la plataforma TCW (±0.01 a ±0.04 por empleado en un
        // mes). Se usa Out − In solo si coincide con el `hours` guardado (±0.01):
        // si no (horas ajustadas a mano u otro criterio), se respeta lo guardado.
        const tcwInMin = this.timeToMinutes(tcwIn);
        const tcwOutMin = this.timeToMinutes(tcwOut);
        let tcwWorkedExact = tcwWorked;
        if (tcwInMin !== null && tcwOutMin !== null) {
          let spanMin = tcwOutMin - tcwInMin;
          if (spanMin < 0) spanMin += 24 * 60;
          if (Math.abs(spanMin / 60 - tcwWorked) <= 0.011) tcwWorkedExact = spanMin / 60;
        }

        const rowsForInterval = rowsByInterval[i].length ? rowsByInterval[i] : [null];

        // El tcw_time_in real va en la fila cuya PROPIA entrada está más
        // cerca de la hora real de entrada del periodo, y el tcw_time_out
        // real en la fila cuya PROPIA salida está más cerca de la hora
        // real de salida — de forma independiente, así que pueden caer en
        // filas distintas (p.ej. la 1ra recibe el tcw_in y la ÚLTIMA el
        // tcw_out, aunque haya filas intermedias sin ninguno de los dos).
        // Con una sola fila (o el placeholder de "sin actividad"), ambos
        // caen ahí sin importar si esa fila tiene el lado in/out vacío.
        let winInIdx = 0;
        let winOutIdx = rowsForInterval.length - 1;
        if (rowsForInterval.length > 1) {
          let bestIn = Infinity;
          let bestOut = Infinity;
          rowsForInterval.forEach((seg, idx) => {
            const dIn = minutesDiff(seg?.in_time ?? null, tcwIn) ?? Infinity;
            if (dIn < bestIn) { bestIn = dIn; winInIdx = idx; }
            const dOut = minutesDiff(seg?.out_time ?? null, tcwOut) ?? Infinity;
            if (dOut < bestOut) { bestOut = dOut; winOutIdx = idx; }
          });
        }

        // Suma de horas de Activity de TODOS los segmentos de este
        // periodo, para comparar contra tcwWorked UNA vez (en la fila que
        // gana el tcw_out) en vez de comparar el total del periodo
        // contra un solo segmento suelto.
        const groupActWorked = rowsForInterval.reduce((sum: number, s) => {
          const w = (s?.in_time && s?.out_time) ? diffHours(s.in_time, s.out_time) : 0;
          return sum + w;
        }, 0);
        const groupHasActivity = rowsForInterval.every((s) => s?.in_time && s?.out_time);

        rowsForInterval.forEach((seg, subIdx) => {
          const isWinIn = subIdx === winInIdx;
          const isWinOut = subIdx === winOutIdx;
          const actInTime = seg?.in_time ?? null;
          const actInEvent = seg?.in_label ?? null;
          const actOutTime = seg?.out_time ?? null;
          const actOutEvent = seg?.out_label ?? null;

          // Worked hours solo se calcula si HAY los dos lados — null (no 0)
          // cuando falta uno, para no confundir "sin dato" con "0 horas".
          const actWorked = (actInTime && actOutTime) ? diffHours(actInTime, actOutTime) : null;

          // FIX 2026-08-25 (8) + (9): cuando un periodo del TCW se
          // desglosa en varias filas, el tcw_time_in real solo va en la
          // fila ganadora "in" y el tcw_time_out real solo en la fila
          // ganadora "out" (ver arriba) — un clock_out de re-checada a
          // medio periodo NO es el cierre real aunque sea la primera fila.
          // Las horas/paid/unpaid del TCW y la comparación de diferencia
          // van junto a la fila ganadora "out", sumando TODOS los
          // segmentos del periodo, no solo ese.
          const differenceHours = isWinOut
            ? (groupHasActivity ? this.round2(tcwWorked - groupActWorked) : null)
            : null;
          const status: 'fine' | 'error' = isWinOut
            ? (!groupHasActivity || (differenceHours !== null && Math.abs(differenceHours) > 0.08) ? 'error' : 'fine')
            : 'error';

          result.push({
            tcw_record_id: interval.id,
            tcw_employee: employee,
            tcw_date: date,
            tcw_time_in: isWinIn ? tcwIn : null,
            tcw_time_out: isWinOut ? tcwOut : null,
            tcw_hours: isWinOut ? tcwWorked : 0,
            tcw_hours_exact: isWinOut ? tcwWorkedExact : 0,
            tcw_paid_break: isWinOut ? this.round2(Number(interval.paid_break ?? 0)) : 0,
            tcw_unpaid_break: isWinOut ? this.round2(Number(interval.unpaid_break ?? 0)) : 0,
            tcw_total_hours: tcwTotalHours,
            activity_in_event: actInEvent,
            activity_out_event: actOutEvent,
            activity_in_time: actInTime,
            activity_out_time: actOutTime,
            activity_worked_hours: actWorked,
            activity_source: activitySource,
            difference_hours: differenceHours,
            status,
          });
        });
      }
    }

    // FIX 2026-08-25 (7): las filas "extra" de un periodo partido (ver
    // arriba) no tienen tcw_time_in propio (null) — ordenar SOLO por
    // tcw_time_in las mandaba siempre al final del día sin importar su
    // hora real, deshaciendo el orden cronológico recién armado. Se usa
    // tcw_time_in si existe, si no la hora de Activity de esa misma fila,
    // para que caiga en su posición real.
    const sortKey = (r: DetailRow): number | null =>
      this.timeToMinutes(r.tcw_time_in) ?? this.timeToMinutes(r.activity_in_time) ?? this.timeToMinutes(r.activity_out_time);

    result.sort((a, b) => {
      if (a.tcw_date === b.tcw_date) {
        if (a.tcw_employee === b.tcw_employee) {
          const aMin = sortKey(a);
          const bMin = sortKey(b);
          if (aMin === null && bMin === null) return 0;
          if (aMin === null) return 1;
          if (bMin === null) return -1;
          return aMin - bMin;
        }
        return a.tcw_employee.localeCompare(b.tcw_employee);
      }
      return a.tcw_date.localeCompare(b.tcw_date);
    });

    return result;
  }

  // TCW (payroll_timesheet_records) del rango, filtrado por empleado con
  // búsqueda parcial por texto. Lo comparten el detalle de auditoría y los
  // controles del Excel NOVA/V-O, para que ambos lean exactamente lo mismo.
  private async loadFilteredTcwRecords(
    start_date: string,
    end_date: string,
    employees?: string[],
  ): Promise<TimesheetRecord[]> {
    const tcwRows = await this.timesheetRecordRepository
      .createQueryBuilder('t')
      .where('t.day_date >= :start_date::date', { start_date })
      .andWhere('t.day_date <= :end_date::date', { end_date })
      .orderBy('t.day_date', 'ASC')
      .addOrderBy('t.employee', 'ASC')
      .getMany();

    // Búsqueda por texto parcial (igual que el filtro "employee" de la tabla
    // cruda, que hace LIKE %texto%): esto es un search box, no un cruce
    // TCW-vs-Activity, así que NO se usa matchScoreDetail aquí (esa función
    // exige tokens completos y rompe la búsqueda por nombre parcial).
    return employees?.length
      ? tcwRows.filter(row => {
        const name = row.employee.toLowerCase();
        return employees.some(emp => name.includes(String(emp).toLowerCase().trim()));
      })
      : tcwRows;
  }

  async getClockComparisonDetailRecords(
    start_date: string,
    end_date: string,
    employees?: string[],
  ) {
    const filteredTcwRows = await this.loadFilteredTcwRecords(start_date, end_date, employees);

    // Sin filtro de empleado, esto compara CADA registro TCW del rango contra
    // TODOS los empleados de Activity Report (costo O(TCW x Activity), y el
    // resultado se manda entero al front sin paginar). En un rango amplio sin
    // filtrar esto puede tardar minutos y colgar la pestaña — mejor cortar
    // con un mensaje claro que dejar que el usuario tenga que cerrarla.
    const MAX_UNFILTERED_ROWS = 5000;
    if (!employees?.length && filteredTcwRows.length > MAX_UNFILTERED_ROWS) {
      throw new BadRequestException(
        `El rango trae ${filteredTcwRows.length} registros TCW sin filtrar por empleado — ` +
        `demasiado para comparar de una vez (máximo ${MAX_UNFILTERED_ROWS}). ` +
        `Filtra por empleado o acorta el rango de fechas.`,
      );
    }

    let activityOneData: any[] = [];
    let oneError: any = null;
    try {
      const baseUrl = process.env.ACTIVITY_REPORT_ONE_API;
      const url = `${baseUrl}/new-activity/clock-report/data`;
      console.log(`🔵 [detail-records][Activity ONE] POST ${url} | rango ${start_date} a ${end_date}`);
      const { data } = await axios.post(
        url,
        { start_date, end_date },
        { timeout: 15_000, headers: this.getActivityOneAuthHeaders() },
      );
      activityOneData = data?.data ?? [];
      console.log(`🔵 [detail-records][Activity ONE] OK -> ${activityOneData.length} registros`);
    } catch (error) {
      oneError = {
        message: error.message,
        status: error.response?.status ?? null,
        response_data: error.response?.data ?? null,
        base_url: process.env.ACTIVITY_REPORT_ONE_API ?? null,
      };
      console.error(
        `🔴 [detail-records][Activity ONE] FALLÓ -> status=${error.response?.status ?? 'sin respuesta'} | url=${process.env.ACTIVITY_REPORT_ONE_API}/new-activity/clock-report/data | mensaje="${error.message}" | body=${JSON.stringify(error.response?.data ?? null)}`,
      );
    }

    let activityVoutData: any[] = [];
    let voutError: any = null;
    let voutRawEventsSample: any[] = [];
    let voutRawEventTypeCounts: Record<string, number> = {};
    try {
      const baseUrl = process.env.VOUT_API;
      // /activity_report/clock-report/data exige JWT de usuario (401 siempre
      // en server-to-server). El endpoint correcto para esto es
      // /activity_report/clock-events — sin auth, hecho para consumo
      // backend-a-backend (confirmado en el código fuente de vout-api).
      // Devuelve eventos crudos por día; se agrupan a filas por
      // (fecha, empleado) con buildVoutRowsFromClockEvents.
      const { data } = await axios.post(
        `${baseUrl}/activity_report/clock-events`,
        { start_date, end_date },
        { timeout: 15_000 },
      );
      const dateGroups = data?.data ?? [];
      activityVoutData = this.buildVoutRowsFromClockEvents(dateGroups);
      // DEBUG temporal: evidencia cruda para confirmar si VOUT manda
      // type:'lunch' explícito o si el break viene como un segundo par
      // clock_out/clock_in. Ver nota de borrado más abajo.
      for (const group of dateGroups) {
        for (const ev of group?.events ?? []) {
          voutRawEventTypeCounts[ev.type] = (voutRawEventTypeCounts[ev.type] ?? 0) + 1;
        }
      }
      voutRawEventsSample = dateGroups
        .flatMap((g: any) => (g?.events ?? []).map((ev: any) => ({ date: g.date, ...ev })))
        .slice(0, 15);
    } catch (error) {
      voutError = {
        message: error.message,
        status: error.response?.status ?? null,
        response_data: error.response?.data ?? null,
        base_url: process.env.VOUT_API ?? null,
      };
      console.error('⚠️ [detail-records] Activity VOUT clock-report/data failed:', error.message);
    }

    const oneIndex = this.buildActivityIndexDetail(activityOneData);
    const voutIndex = this.buildActivityIndexDetail(activityVoutData);

    // DEBUG temporal: escribe la evidencia a un archivo en vez de solo
    // console.log, para no depender de que alguien copie/pegue logs de
    // consola. Se sobreescribe en cada llamada. Borrar este bloque (y los
    // imports de fs/path arriba) una vez diagnosticado.
    try {
      fs.writeFileSync(
        path.join(process.cwd(), 'debug_vout_diagnostic.json'),
        JSON.stringify({
          generated_at: new Date().toISOString(),
          start_date,
          end_date,
          activityOneData_count: activityOneData.length,
          activityVoutData_count: activityVoutData.length,
          activityOneData_sample: activityOneData.slice(0, 3),
          activityVoutData_sample: activityVoutData.slice(0, 3),
          oneError,
          voutError,
          oneIndex_employee_count: oneIndex.size,
          voutIndex_employee_count: voutIndex.size,
          oneIndex_employee_names: [...oneIndex.keys()].slice(0, 10),
          voutIndex_employee_names: [...voutIndex.keys()].slice(0, 10),
          tcw_employee_names_sample: [...new Set(filteredTcwRows.map(r => r.employee))].slice(0, 10),
          voutRawEventTypeCounts,
          voutRawEventsSample,
        }, null, 2),
        'utf-8',
      );
    } catch (e) {
      console.error('⚠️ [detail-records] No se pudo escribir debug_vout_diagnostic.json:', e.message);
    }

    return this.buildClockComparisonDetailRows(filteredTcwRows, oneIndex, voutIndex);
  }

  // FIX 2026-08-31: el reporte NOVA/V-O se generaba con html2canvas en el
  // FRONTEND (screenshot del DOM) — nada de eso es confiable para un
  // documento de auditoría: depende de que los fonts ya hayan cargado en
  // ESE navegador, cualquiera puede alterar el DOM antes de capturar, y no
  // queda ningún registro server-side de qué se generó. Ahora la imagen se
  // renderiza acá, con los mismos datos que ya sirve
  // getClockComparisonDetailRecords (single source of truth con la tabla
  // de auditoría) y el mismo patrón puppeteer que ya usa este service para
  // los PDFs de payroll (ver renderEmployeePdf más arriba).
  // Agrupa el detalle por empleado y por día para el reporte NOVA/V-O. La
  // clave de agrupado se normaliza (minúsculas, sin acentos, sin puntuación
  // ni espacios repetidos): si TCW trae a la misma persona escrita distinto
  // ("GONZALEZ JAVIER" vs "Gonzalez  Javier"), antes se partía en 2 filas
  // del reporte, cada una con un total parcial. Se muestra el primer
  // nombre que aparece. Cada intervalo de TCW suma UNA sola vez: en el
  // detalle solo la fila "ganadora" de cada intervalo trae tcw_hours > 0.
  //
  // Por día también se junta lo de Activity (horas, si está completo, si cae
  // fuera de tolerancia) para la hoja "Detalle por día" del Excel. Cada
  // segmento de Activity cae en UNA sola fila del detalle (los eventos in/out
  // se reparten entre los turnos del TCW sin repetirse), así que sumar
  // activity_worked_hours de las filas del día no duplica horas. Si el MISMO
  // día llega con 2 escrituras del nombre en TCW, cada una se cruza por
  // separado contra TODO el Activity del día: sus horas de Activity se toman
  // de UNA sola (la mayor) en vez de sumarse, o el día quedaría duplicado.
  private aggregateNovaVoutDetail(
    detailRows: ReturnType<PayrollService['buildClockComparisonDetailRows']>,
  ): {
    employees: Array<{ employee: string; totalHours: number; hasOne: boolean; hasVout: boolean }>;
    days: NovaVoutDay[];
  } {
    const employeesByKey = new Map<string, { employee: string; totalHours: number; hasOne: boolean; hasVout: boolean }>();
    const daysByKey = new Map<string, Omit<NovaVoutDay, 'activityHours'> & { activityByName: Map<string, number> }>();

    for (const r of detailRows) {
      const rawName = r.tcw_employee;
      if (!rawName) continue;
      const empKey = this.normalizeName(rawName) || rawName;

      let emp = employeesByKey.get(empKey);
      if (!emp) {
        emp = { employee: rawName, totalHours: 0, hasOne: false, hasVout: false };
        employeesByKey.set(empKey, emp);
      }

      // Horas exactas (sin redondear por periodo): así el total cuadra con el
      // Total Hours de la plataforma TCW. Se redondea una sola vez al final.
      const hours = Number(r.tcw_hours_exact ?? r.tcw_hours ?? 0);
      emp.totalHours += hours;
      if (r.activity_source === 'Activity ONE') emp.hasOne = true;
      if (r.activity_source === 'Activity VOUT') emp.hasVout = true;

      const dayKey = `${empKey}__${r.tcw_date}`;
      let day = daysByKey.get(dayKey);
      if (!day) {
        day = {
          employee: emp.employee,
          date: r.tcw_date,
          hours: 0,
          source: null,
          activityByName: new Map<string, number>(),
          hasActivityEvents: false,
          activityIncomplete: false,
          diffExceeded: false,
        };
        daysByKey.set(dayKey, day);
      }
      day.hours += hours;
      if (!day.source && r.activity_source) day.source = r.activity_source;

      // Activity: horas de los pares completos (null = el par no está
      // completo, no suma), y banderas para el estado del día. difference_hours
      // solo viene en la fila de cierre del turno y su status es el de la tabla.
      if (r.activity_worked_hours !== null && r.activity_worked_hours !== undefined) {
        day.activityByName.set(rawName, (day.activityByName.get(rawName) ?? 0) + Number(r.activity_worked_hours));
      }
      if (r.activity_in_time || r.activity_out_time) day.hasActivityEvents = true;
      if (!(r.activity_in_time && r.activity_out_time)) day.activityIncomplete = true;
      if (r.difference_hours !== null && r.status === 'error') day.diffExceeded = true;
    }

    return {
      employees: Array.from(employeesByKey.values()),
      days: Array.from(daysByKey.values()).map(({ activityByName, ...day }) => ({
        ...day,
        activityHours: activityByName.size
          ? this.round2(Math.max(...Array.from(activityByName.values())))
          : null,
      })),
    };
  }

  private buildNovaVoutReportRows(
    detailRows: ReturnType<PayrollService['buildClockComparisonDetailRows']>,
  ): Array<{ employee: string; nova: number; vo: number; total: number; column: 'NOVA' | 'V-O' }> {
    const { employees } = this.aggregateNovaVoutDetail(detailRows);

    // La fuente es un atributo del EMPLEADO, no del día: la sumatoria de
    // TCW Hours va ENTERA a una sola columna (ONE→NOVA tiene prioridad
    // sobre VOUT, igual que el fallback que ya usa activitySource más
    // arriba; sin ningún día con fuente registrada, default a NOVA).
    return employees
      .map((e) => {
        const total = this.round2(e.totalHours);
        const isVout = !e.hasOne && e.hasVout;
        return {
          employee: e.employee,
          nova: isVout ? 0 : total,
          vo: isVout ? total : 0,
          total,
          column: (isVout ? 'V-O' : 'NOVA') as 'NOVA' | 'V-O',
        };
      })
      .sort((a, b) => a.employee.localeCompare(b.employee, 'es'));
  }

  private buildNovaVoutReportHtml(
    rows: Array<{ employee: string; nova: number; vo: number; total: number }>,
    start_date: string,
    end_date: string,
  ): string {
    const fmtEs = (n: number): string => {
      if (!n) return '';
      return String(Math.round(n * 100) / 100).replace('.', ',');
    };
    const fmtPeriodDate = (value: string): string => {
      const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return m ? `${m[2]}/${m[3]}/${m[1]}` : (value || '—');
    };
    const escapeHtml = (s: string): string =>
      String(s ?? '').replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
      ));

    const periodo = `${fmtPeriodDate(start_date)} - ${fmtPeriodDate(end_date)}`;

    const bodyRows = rows.map((r, idx) => `
        <tr class="${idx % 2 === 1 ? 'row-alt' : ''}">
          <td class="col-nro">${idx + 1}</td>
          <td class="col-name">${escapeHtml(r.employee)}</td>
          <td class="col-num">${fmtEs(r.nova)}</td>
          <td class="col-num">${fmtEs(r.vo)}</td>
          <td class="col-num col-total">${fmtEs(r.total)}</td>
          <td class="col-period">${periodo}</td>
        </tr>`).join('');

    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; background: #fff; font-family: Arial, Helvetica, sans-serif; }
  #report-container { display: inline-block; padding: 16px; background: #fff; }
  table { border-collapse: collapse; font-size: 13px; }
  th {
    background: #1e4d8c; color: #fff; font-weight: 700;
    padding: 8px 12px; text-align: center; border: 1px solid #163a68;
  }
  td { padding: 6px 12px; border: 1px solid #d7e0ee; color: #1a2c4e; }
  th.col-nro, td.col-nro { width: 48px; text-align: center; }
  th.col-name { text-align: left; }
  td.col-name { text-align: left; font-weight: 600; }
  td.col-num { text-align: right; }
  td.col-total { font-weight: 700; }
  td.col-period { text-align: center; white-space: nowrap; }
  tr.row-alt td { background: #eef3fb; }
</style>
</head>
<body>
  <div id="report-container">
    <table>
      <thead>
        <tr>
          <th class="col-nro">Nro.</th>
          <th class="col-name">NOMBRE</th>
          <th>NOVA</th>
          <th>V-O</th>
          <th>TOTAL HORAS</th>
          <th>PERIODO</th>
        </tr>
      </thead>
      <tbody>${bodyRows}
      </tbody>
    </table>
  </div>
</body>
</html>`;
  }

  async generateNovaVoutReportImage(
    start_date: string,
    end_date: string,
    employees?: string[],
  ): Promise<Buffer> {
    const detailRows = await this.getClockComparisonDetailRecords(start_date, end_date, employees);
    const reportRows = this.buildNovaVoutReportRows(detailRows);
    const html = this.buildNovaVoutReportHtml(reportRows, start_date, end_date);

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(0);
      page.setDefaultTimeout(0);

      await page.setContent(html, { waitUntil: 'load', timeout: 0 });

      const dimensions = await page.evaluate(() => {
        const el = document.getElementById('report-container');
        return el
          ? { width: el.offsetWidth, height: el.offsetHeight }
          : { width: 900, height: 600 };
      });

      await page.setViewport({
        width: Math.ceil(dimensions.width),
        height: Math.ceil(dimensions.height),
        deviceScaleFactor: 2,
      });

      const screenshot = await page.screenshot({ type: 'png' });
      return Buffer.from(screenshot);
    } finally {
      await browser.close();
    }
  }

  // Hallazgos de calidad de datos en los registros TCW del rango, que son las
  // causas típicas de que un total "no cuadre" con lo que alguien espera. La
  // suma del reporte NO los corrige (suma lo que hay en la tabla): solo los
  // señala para revisarlos contra TCW.
  private buildTcwDataFindings(
    rows: TimesheetRecord[],
  ): Array<{ type: string; employee: string; date: string; detail: string }> {
    const findings: Array<{ type: string; employee: string; date: string; detail: string }> = [];
    const fmt = (n: number | string) => this.round2(n).toFixed(2);
    const dayOf = (r: TimesheetRecord) => String(r.day_date).slice(0, 10);
    const keyOf = (r: TimesheetRecord) => this.normalizeName(r.employee) || r.employee;
    const validClock = (v: string | null | undefined) =>
      /^\d{1,2}:\d{2}(:\d{2})?(\s*(AM|PM))?$/i.test(String(v ?? '').trim());

    // 1. Misma persona escrita distinto en TCW (el reporte las une en una fila).
    const spellingsByKey = new Map<string, Set<string>>();
    for (const r of rows) {
      const key = keyOf(r);
      if (!spellingsByKey.has(key)) spellingsByKey.set(key, new Set());
      spellingsByKey.get(key)!.add(r.employee);
    }
    for (const spellings of spellingsByKey.values()) {
      if (spellings.size > 1) {
        const list = [...spellings];
        findings.push({
          type: 'Nombre escrito distinto',
          employee: list[0],
          date: '—',
          detail: `Se unieron en una sola fila: ${list.map((s) => `"${s}"`).join(' + ')}`,
        });
      }
    }

    // 2. Registros idénticos repetidos (suman más de una vez).
    const seen = new Map<string, { count: number; row: TimesheetRecord }>();
    for (const r of rows) {
      const k = [keyOf(r), dayOf(r), r.time_in ?? '', r.time_out ?? '', r.hour_type ?? '', fmt(r.hours)].join('|');
      const entry = seen.get(k);
      if (entry) entry.count += 1;
      else seen.set(k, { count: 1, row: r });
    }
    for (const { count, row } of seen.values()) {
      if (count > 1) {
        findings.push({
          type: 'Registro repetido',
          employee: row.employee,
          date: dayOf(row),
          detail: `${count} registros idénticos (${row.time_in ?? '—'} → ${row.time_out ?? '—'}, ${fmt(row.hours)} h c/u): suman ${fmt(count * Number(row.hours))} h`,
        });
      }
    }

    // 3. Marcaciones con entrada y sin salida: TCW las guarda con 0 horas.
    for (const r of rows) {
      if (validClock(r.time_in) && !validClock(r.time_out)) {
        findings.push({
          type: 'Sin hora de salida',
          employee: r.employee,
          date: dayOf(r),
          detail: `Entrada ${r.time_in} sin salida: cuenta ${fmt(r.hours)} h`,
        });
      }
    }

    // 4. Tipos de hora distintos de Regular (se incluyen en el total).
    const byType = new Map<string, { employee: string; date: string; type: string; hours: number }>();
    for (const r of rows) {
      const type = String(r.hour_type ?? '').trim() || 'Regular';
      if (type.toLowerCase() === 'regular') continue;
      const k = `${keyOf(r)}|${dayOf(r)}|${type.toLowerCase()}`;
      const entry = byType.get(k);
      if (entry) entry.hours += Number(r.hours || 0);
      else byType.set(k, { employee: r.employee, date: dayOf(r), type, hours: Number(r.hours || 0) });
    }
    for (const t of byType.values()) {
      findings.push({
        type: 'Tipo de hora distinto de Regular',
        employee: t.employee,
        date: t.date,
        detail: `${t.type}: ${fmt(t.hours)} h (incluidas en el total)`,
      });
    }

    return findings.sort(
      (a, b) =>
        a.type.localeCompare(b.type, 'es') ||
        a.employee.localeCompare(b.employee, 'es') ||
        a.date.localeCompare(b.date),
    );
  }

  // Excel del reporte NOVA/V-O: misma fuente de datos y misma regla de
  // clasificación que la imagen (buildNovaVoutReportRows), más una hoja
  // "Detalle por día" para poder rastrear de dónde sale cada total (horas de
  // TCW y de Activity del mismo día, su diferencia y el estado FINE/ERROR; los
  // días con 0.00 horas de TCW quedan resaltados) y una hoja "Controles" con
  // los hallazgos de calidad de datos de TCW (buildTcwDataFindings).
  private async buildNovaVoutReportWorkbook(
    rows: Array<{ employee: string; nova: number; vo: number; total: number; column: 'NOVA' | 'V-O' }>,
    days: NovaVoutDay[],
    findings: Array<{ type: string; employee: string; date: string; detail: string }>,
    start_date: string,
    end_date: string,
  ): Promise<Buffer> {
    const HEADER_BG = 'FF1E4D8C';
    const ALT_BG = 'FFEEF3FB';
    const TOTAL_BG = 'FFD9E4F5';
    const ZERO_BG = 'FFFDE8E8';
    const ERROR_BG = ZERO_BG;
    const ERROR_FG = 'FFB42318';
    const OK_BG = 'FFE6F4EA';
    const OK_FG = 'FF1B6E3C';
    // Misma tolerancia con la que buildClockComparisonDetailRows marca un
    // turno como ERROR: diferencia TCW vs Activity mayor a 0.08 h (≈5 min).
    const DIFF_TOLERANCE_HOURS = 0.08;
    const LINE_COLOR = 'FFD7E0EE';
    const HOURS_FMT = '0.00';

    const thin = { style: 'thin' as const, color: { argb: LINE_COLOR } };
    const cellBorder = { top: thin, left: thin, bottom: thin, right: thin };

    const fmtPeriodDate = (value: string): string => {
      const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return m ? `${m[2]}/${m[3]}/${m[1]}` : (value || '—');
    };
    const periodo = `${fmtPeriodDate(start_date)} - ${fmtPeriodDate(end_date)}`;

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Nova ONE';
    wb.created = new Date();

    const styleHeaderRow = (row: ExcelJS.Row, columnCount: number) => {
      row.height = 24;
      for (let c = 1; c <= columnCount; c++) {
        const cell = row.getCell(c);
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11, name: 'Arial' };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_BG } };
        cell.border = cellBorder;
      }
    };

    // ── Hoja 1: resumen (mismas columnas que la imagen) ──────────────
    const ws = wb.addWorksheet('Reporte NOVA-VO', {
      properties: { tabColor: { argb: HEADER_BG } },
    });
    ws.columns = [
      { header: 'Nro.', key: 'nro', width: 7 },
      { header: 'NOMBRE', key: 'employee', width: 34 },
      { header: 'NOVA', key: 'nova', width: 12 },
      { header: 'V-O', key: 'vo', width: 12 },
      { header: 'TOTAL HORAS', key: 'total', width: 15 },
      { header: 'PERIODO', key: 'periodo', width: 25 },
    ];
    styleHeaderRow(ws.getRow(1), 6);

    rows.forEach((r, idx) => {
      const rowNumber = idx + 2;
      const excelRow = ws.addRow({
        nro: idx + 1,
        employee: r.employee,
        nova: r.nova || null,
        vo: r.vo || null,
        total: { formula: `SUM(C${rowNumber}:D${rowNumber})`, result: r.total },
        periodo,
      });
      excelRow.height = 20;
      const bg = idx % 2 === 1 ? ALT_BG : 'FFFFFFFF';
      for (let c = 1; c <= 6; c++) {
        const cell = excelRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        cell.font = { name: 'Arial', size: 10, color: { argb: 'FF1A2C4E' }, bold: c === 2 || c === 5 };
        cell.alignment = {
          vertical: 'middle',
          horizontal: c === 2 ? 'left' : (c >= 3 && c <= 5 ? 'right' : 'center'),
        };
        cell.border = cellBorder;
        if (c >= 3 && c <= 5) cell.numFmt = HOURS_FMT;
      }
    });

    if (rows.length) {
      const first = 2;
      const last = rows.length + 1;
      const sumNova = this.round2(rows.reduce((s, r) => s + r.nova, 0));
      const sumVo = this.round2(rows.reduce((s, r) => s + r.vo, 0));
      const totalRow = ws.addRow({
        nro: null,
        employee: 'TOTAL',
        nova: { formula: `SUM(C${first}:C${last})`, result: sumNova },
        vo: { formula: `SUM(D${first}:D${last})`, result: sumVo },
        total: { formula: `SUM(E${first}:E${last})`, result: this.round2(sumNova + sumVo) },
        periodo,
      });
      totalRow.height = 22;
      for (let c = 1; c <= 6; c++) {
        const cell = totalRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TOTAL_BG } };
        cell.font = { name: 'Arial', size: 10.5, bold: true, color: { argb: 'FF1A2C4E' } };
        cell.alignment = {
          vertical: 'middle',
          horizontal: c === 2 ? 'left' : (c >= 3 && c <= 5 ? 'right' : 'center'),
        };
        cell.border = cellBorder;
        if (c >= 3 && c <= 5) cell.numFmt = HOURS_FMT;
      }
    }

    ws.views = [{ state: 'frozen', ySplit: 1 }];

    // ── Hoja 2: detalle por empleado y día (para rastrear cada total) ──
    // Horas de TCW junto a las de Activity del mismo día. Sin datos de
    // Activity se muestra "—" y no 0: "sin dato" no es lo mismo que 0 horas.
    const detail = wb.addWorksheet('Detalle por día', {
      properties: { tabColor: { argb: 'FF37474F' } },
    });
    detail.columns = [
      { header: 'EMPLEADO', key: 'employee', width: 34 },
      { header: 'FECHA', key: 'date', width: 14 },
      { header: 'TCW HORAS (DÍA)', key: 'hours', width: 17 },
      { header: 'ACTIVITY HORAS (DÍA)', key: 'activityHours', width: 20 },
      { header: 'DIFERENCIA (TCW − ACTIVITY)', key: 'diff', width: 21 },
      { header: 'FUENTE ACTIVITY', key: 'source', width: 18 },
      { header: 'COLUMNA', key: 'column', width: 16 },
      { header: 'ESTADO', key: 'status', width: 14 },
      { header: 'OBSERVACIÓN', key: 'note', width: 68 },
    ];
    styleHeaderRow(detail.getRow(1), 9);
    detail.getRow(1).height = 36; // encabezados de 2 líneas, sin recortar

    const columnByEmployee = new Map<string, string>(rows.map((r) => [r.employee, r.column]));
    const sortedDays = [...days].sort(
      (a, b) => a.employee.localeCompare(b.employee, 'es') || a.date.localeCompare(b.date),
    );

    sortedDays.forEach((d, idx) => {
      const rowNumber = idx + 2;
      const hours = this.round2(d.hours);
      // La diferencia solo se calcula con Activity completo: con un par
      // incompleto las horas de Activity son parciales y restarlas contra
      // TCW mostraría una diferencia que en realidad es un dato faltante.
      const diff = d.activityHours !== null && !d.activityIncomplete
        ? this.round2(hours - d.activityHours)
        : null;
      const dayOff = diff !== null && Math.abs(diff) > DIFF_TOLERANCE_HOURS;

      // FINE/ERROR sobre el TOTAL DEL DÍA (lo que muestran las columnas): sin
      // Activity, Activity incompleto o diferencia fuera de tolerancia = ERROR.
      // La tabla de In/Out Auditoría lo evalúa por turno; si algún turno
      // difiere pero el total del día cuadra (p.ej. el almuerzo se marcó a
      // distinta hora en cada sistema) el día queda FINE y se avisa en la nota.
      const isError = !d.source || d.activityIncomplete || dayOff;
      const notes: string[] = [];
      if (!d.source) notes.push('Sin datos de Activity');
      else if (!d.hasActivityEvents) notes.push('Activity sin marcaciones ese día');
      else if (d.activityIncomplete) notes.push('Activity incompleto: falta entrada o salida en algún turno');
      if (hours === 0 && (d.activityHours ?? 0) > 0) notes.push('TCW en 0 h, pero Activity sí registra horas');
      else if (dayOff) notes.push('Diferencia fuera de tolerancia (≈5 min)');
      else if (!isError && d.diffExceeded) notes.push('El total del día cuadra, pero algún turno difiere entre TCW y Activity');

      const excelRow = detail.addRow({
        employee: d.employee,
        date: d.date,
        hours,
        activityHours: d.activityHours ?? '—',
        diff: diff === null ? '—' : { formula: `ROUND(C${rowNumber}-D${rowNumber},2)`, result: diff },
        source: d.source ?? '—',
        column: columnByEmployee.get(d.employee) ?? '—',
        status: isError ? 'ERROR' : 'FINE',
        note: notes.join('; '),
      });
      excelRow.height = 18;
      const bg = hours === 0 ? ZERO_BG : 'FFFFFFFF';
      for (let c = 1; c <= 9; c++) {
        const cell = excelRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        cell.font = { name: 'Arial', size: 10, color: { argb: 'FF1A2C4E' }, bold: c === 1 };
        cell.alignment = {
          vertical: 'middle',
          horizontal: c === 1 || c === 9 ? 'left' : (c >= 3 && c <= 5 ? 'right' : 'center'),
        };
        cell.border = cellBorder;
        if (c >= 3 && c <= 5) cell.numFmt = HOURS_FMT;
      }

      // ESTADO con color propio para verlo de un vistazo.
      const statusCell = excelRow.getCell(8);
      statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: isError ? ERROR_BG : OK_BG } };
      statusCell.font = { name: 'Arial', size: 10, bold: true, color: { argb: isError ? ERROR_FG : OK_FG } };
    });

    detail.views = [{ state: 'frozen', ySplit: 1 }];
    detail.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 9 } };

    // ── Hoja 3: controles de calidad de datos de TCW ───────────────────
    const controls = wb.addWorksheet('Controles', {
      properties: { tabColor: { argb: 'FFB45309' } },
    });
    controls.columns = [
      { header: 'CONTROL', key: 'type', width: 32 },
      { header: 'EMPLEADO', key: 'employee', width: 34 },
      { header: 'FECHA', key: 'date', width: 14 },
      { header: 'DETALLE', key: 'detail', width: 90 },
    ];
    styleHeaderRow(controls.getRow(1), 4);

    const flagged = findings.length > 0;
    const controlRows = flagged
      ? findings
      : [{
        type: 'Sin hallazgos',
        employee: '—',
        date: '—',
        detail: 'No se detectaron registros repetidos, marcaciones sin salida, tipos de hora distintos de Regular ni nombres escritos distinto en el rango.',
      }];

    controlRows.forEach((f) => {
      const excelRow = controls.addRow(f);
      excelRow.height = 18;
      for (let c = 1; c <= 4; c++) {
        const cell = excelRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: flagged ? 'FFFFF3CD' : 'FFFFFFFF' } };
        cell.font = { name: 'Arial', size: 10, color: { argb: 'FF1A2C4E' }, bold: c === 1 };
        cell.alignment = { vertical: 'middle', horizontal: c === 3 ? 'center' : 'left', wrapText: c === 4 };
        cell.border = cellBorder;
      }
    });

    controls.views = [{ state: 'frozen', ySplit: 1 }];
    if (flagged) {
      controls.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 4 } };
    }

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  async exportNovaVoutReportExcel(
    start_date: string,
    end_date: string,
    employees?: string[],
  ): Promise<Buffer> {
    const detailRows = await this.getClockComparisonDetailRecords(start_date, end_date, employees);
    const reportRows = this.buildNovaVoutReportRows(detailRows);
    const { days } = this.aggregateNovaVoutDetail(detailRows);
    const tcwRows = await this.loadFilteredTcwRecords(start_date, end_date, employees);
    const findings = this.buildTcwDataFindings(tcwRows);
    return this.buildNovaVoutReportWorkbook(reportRows, days, findings, start_date, end_date);
  }

  private async buildClockComparisonDetailWorkbook(
    data: ReturnType<PayrollService['buildClockComparisonDetailRows']>,
  ): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Nova ONE';
    wb.created = new Date();

    const ws = wb.addWorksheet('Clock Comparison Detail', {
      properties: { tabColor: { argb: 'FF1A2C4E' } },
    });

    const columns = [
      { header: 'Employee', key: 'tcw_employee', width: 28 },
      { header: 'Date', key: 'tcw_date', width: 14 },
      { header: 'TCW — Time In', key: 'tcw_time_in', width: 16 },
      { header: 'TCW — Time Out', key: 'tcw_time_out', width: 16 },
      { header: 'TCW — Hours', key: 'tcw_hours', width: 14 },
      { header: 'Activity — In Event', key: 'activity_in_event', width: 16 },
      { header: 'Activity — Out Event', key: 'activity_out_event', width: 16 },
      { header: 'Activity — In Time', key: 'activity_in_time', width: 18 },
      { header: 'Activity — Out Time', key: 'activity_out_time', width: 18 },
      { header: 'Activity — Worked Hrs', key: 'activity_worked_hours', width: 20 },
      { header: 'Activity — Source', key: 'activity_source', width: 18 },
      { header: 'Difference Hours', key: 'difference_hours', width: 18 },
      { header: 'Status', key: 'status', width: 12 },
      { header: 'Time Break', key: 'time_break', width: 14 },
    ];

    ws.columns = columns;

    const headerRow = ws.getRow(1);
    headerRow.height = 28;

    const tcwHeaderColor = 'FF1A2C4E';
    const actHeaderColor = 'FF1565C0';
    const metaHeaderColor = 'FF37474F';

    const headerColors: Record<number, string> = {
      1: tcwHeaderColor, 2: tcwHeaderColor,
      3: tcwHeaderColor, 4: tcwHeaderColor, 5: tcwHeaderColor,
      6: actHeaderColor, 7: actHeaderColor, 8: actHeaderColor, 9: actHeaderColor, 10: actHeaderColor, 11: actHeaderColor,
      12: metaHeaderColor, 13: metaHeaderColor, 14: metaHeaderColor,
    };

    for (let c = 1; c <= columns.length; c++) {
      const cell = headerRow.getCell(c);
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10, name: 'Arial' };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: headerColors[c] ?? tcwHeaderColor } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } },
      };
    }

    let currentEmployee = '';
    const ERROR_BG = 'FFFDE8E8';
    const BORDER_COLOR = 'FFAAB4C8';
    const DIVIDER_COLOR = 'FF1A2C4E';

    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const nextRow = data[i + 1];
      const isLastRowOfEmployee = !nextRow || nextRow.tcw_employee !== row.tcw_employee;

      if (row.tcw_employee !== currentEmployee) {
        currentEmployee = row.tcw_employee;
      }

      const isError = row.status === 'error';
      const bgColor = isError ? ERROR_BG : 'FFFFFFFF';

      const excelRow = ws.addRow({
        tcw_employee: row.tcw_employee,
        tcw_date: row.tcw_date,
        tcw_time_in: row.tcw_time_in ?? '—',
        tcw_time_out: row.tcw_time_out ?? '—',
        tcw_hours: row.tcw_hours,
        activity_in_event: row.activity_in_event ?? '—',
        activity_out_event: row.activity_out_event ?? '—',
        activity_in_time: row.activity_in_time ?? '—',
        activity_out_time: row.activity_out_time ?? '—',
        activity_worked_hours: row.activity_worked_hours ?? '—', // null = sin dato, no 0
        activity_source: row.activity_source ?? '—',
        difference_hours: row.difference_hours ?? '—',
        status: row.status.toUpperCase(),
        time_break: (Number(row.tcw_paid_break ?? 0) > 0 || Number(row.tcw_unpaid_break ?? 0) > 0) ? 'SI' : 'NO',
      });

      excelRow.height = 22;

      for (let c = 1; c <= columns.length; c++) {
        const cell = excelRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgColor } };
        cell.font = {
          name: 'Arial',
          size: 9.5,
          color: { argb: 'FF1A2C4E' },
          bold: c === 1 || c === 13,
        };
        cell.alignment = { vertical: 'middle', horizontal: c >= 3 ? 'center' : 'left' };
        cell.border = {
          top: { style: 'thin', color: { argb: BORDER_COLOR } },
          left: { style: 'thin', color: { argb: BORDER_COLOR } },
          bottom: isLastRowOfEmployee
            ? { style: 'medium', color: { argb: DIVIDER_COLOR } }
            : { style: 'thin', color: { argb: BORDER_COLOR } },
          right: { style: 'thin', color: { argb: BORDER_COLOR } },
        };
      }

      const statusCell = excelRow.getCell(13);
      if (isError) {
        statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEF4444' } };
        statusCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9.5, name: 'Arial' };
      } else {
        statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10B981' } };
        statusCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9.5, name: 'Arial' };
      }

      const diffCell = excelRow.getCell(12);
      const diff = Number(row.difference_hours ?? 0);
      diffCell.font = Math.abs(diff) > 0.08
        ? { bold: true, color: { argb: 'FF1A2C4E' }, size: 9.5, name: 'Arial' }
        : { color: { argb: 'FF1A2C4E' }, size: 9.5, name: 'Arial' };

      const hasBreak = Number(row.tcw_paid_break ?? 0) > 0 || Number(row.tcw_unpaid_break ?? 0) > 0;
      const timeBreakCell = excelRow.getCell(14);
      timeBreakCell.fill = {
        type: 'pattern', pattern: 'solid',
        fgColor: { argb: hasBreak ? 'FFFFF3CD' : 'FFFFFFFF' },
      };
      timeBreakCell.font = { bold: true, color: { argb: hasBreak ? 'FF856404' : 'FF6B7280' }, size: 9.5, name: 'Arial' };
    }

    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  async exportClockComparisonDetailRecordsExcel(
    start_date: string,
    end_date: string,
    employees?: string[],
  ): Promise<Buffer> {
    const data = await this.getClockComparisonDetailRecords(start_date, end_date, employees);
    return this.buildClockComparisonDetailWorkbook(data);
  }
}