import type { UploadProgress } from '../common/upload-progress.util'
import { Injectable, BadRequestException } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository, Between } from 'typeorm'
import { UploadValidator, applyCorrections, UploadCorrection, UploadValidationInfo } from '../common/upload-validation.util'
import { updateRecord, deleteRecord, EditableSpec } from '../common/payroll-record-edit.util'
import * as ExcelJS from 'exceljs'
import { InstructorPayroll } from './entities/instructor-payroll.entity'
import { DanubenetHistoryService } from '../danubenet-history/danubenet-history.service'

const EDITABLE_FIELDS: EditableSpec = {
    student_name: { type: 'string', required: true, max: 255 },
    student_phone_number: { type: 'string', max: 50 },
    type: { type: 'string' },
    package: { type: 'string' },
    date_of_btw: { type: 'date', required: true },
    btw_start_time: { type: 'string', max: 20 },
    btw_end_time: { type: 'string', max: 20 },
    number_of_hours: { type: 'number' },
    instructor: { type: 'string', required: true, max: 255 },
    status: { type: 'string', max: 100 },
    location: { type: 'string', max: 255 },
    student_notes: { type: 'string' },
}

@Injectable()
export class InstructorPayrollService {
  constructor(
    @InjectRepository(InstructorPayroll)
    private readonly repo: Repository<InstructorPayroll>,
    private readonly danubenetHistory: DanubenetHistoryService,
  ) {}

  // ── Upload & upsert ────────────────────────────────────────────────────────

  async uploadExcel(buffer: Buffer, onProgress?: (p: Partial<UploadProgress>) => void, corrections?: UploadCorrection[], onlyRows?: number[]): Promise<{ validation?: UploadValidationInfo; inserted: number; updated: number; skipped: number; skipped_assignments: number; duplicates_in_file: number }> {
    onProgress?.({ phase: 'parsing' })
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(buffer)

    const sheet = workbook.worksheets[0]
    if (!sheet) throw new BadRequestException('El archivo Excel no tiene hojas')
    applyCorrections(sheet, corrections ?? [])
    const onlyRowsSet = onlyRows && onlyRows.length ? new Set(onlyRows) : null // reintento: solo estas filas

    // Build header map from first row
    const headerRow = sheet.getRow(1)
    const headers: Record<string, number> = {}
    headerRow.eachCell((cell, col) => {
      const key = String(cell.value ?? '').trim().toLowerCase()
      headers[key] = col
    })

    const col = (names: string[]): number | null => {
      for (const n of names) {
        if (headers[n] !== undefined) return headers[n]
      }
      return null
    }

    const colStudentName    = col(['student name'])
    const colPhone          = col(['student cell', 'student phone number', 'phone', 'phone number'])
    const colType           = col(['btw product', 'type'])
    const colPackage        = col(['service (package)', 'package'])
    const colDate           = col(['date of btw', 'date'])
    const colStartTime      = col(['btw start time', 'start time'])
    const colEndTime        = col(['btw end time', 'end time'])
    const colHours          = col(['number of hours', 'hours'])
    const colInstructor     = col(['instructor'])
    const colStatus         = col(['status'])
    const colLocation       = col(['location'])
    const colNotes          = col(['student notes', 'notes'])

    if (!colStudentName || !colDate || !colInstructor) {
      throw new BadRequestException(
        'Columnas requeridas no encontradas: Student Name, Date of BTW, Instructor',
      )
    }

    const EXCEL_ZERO_DATE = '1899-12-30' // Excel serial 0 — treat as empty

    const getCellValue = (row: ExcelJS.Row, colIdx: number | null): string => {
      if (!colIdx) return ''
      const cell = row.getCell(colIdx)
      if (cell.value === null || cell.value === undefined) return ''
      if (cell.value instanceof Date) {
        const iso = cell.value.toISOString().split('T')[0]
        return iso === EXCEL_ZERO_DATE ? '' : iso
      }
      if (typeof cell.value === 'object' && 'richText' in (cell.value as any)) {
        return (cell.value as any).richText.map((r: any) => r.text).join('')
      }
      const str = String(cell.value).trim()
      return str === EXCEL_ZERO_DATE ? '' : str
    }

    // Times in Excel are stored as Date fractions (base 1899-12-30).
    // We extract HH:MM from the time component, not the date.
    const getCellTimeValue = (row: ExcelJS.Row, colIdx: number | null): string => {
      if (!colIdx) return ''
      const cell = row.getCell(colIdx)
      if (cell.value === null || cell.value === undefined) return ''
      if (cell.value instanceof Date) {
        const h = cell.value.getUTCHours().toString().padStart(2, '0')
        const m = cell.value.getUTCMinutes().toString().padStart(2, '0')
        return `${h}:${m}`
      }
      if (typeof cell.value === 'object' && 'richText' in (cell.value as any)) {
        return (cell.value as any).richText.map((r: any) => r.text).join('')
      }
      return String(cell.value).trim()
    }

    const parseDate = (raw: string): string | null => {
      if (!raw) return null
      // MM/DD/YYYY or YYYY-MM-DD
      const parts = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
      if (parts) return `${parts[3]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`
      return null
    }

    const parseNumber = (raw: string): number | null => {
      const n = parseFloat(raw.replace(/[^0-9.-]/g, ''))
      return isNaN(n) ? null : n
    }

    // ── 1. Parse ALL rows in memory (zero DB calls) ──────────────────────────
    const payloads: Partial<InstructorPayroll>[] = []
    let skipped = 0
    // Filas de "Assignments" (Student Name tipo "Fleet5  Assignments", "HR  Assignments3"): no son BTW de
    // instructor, tienen su propio reporte → se descartan sin guardarlas ni marcarlas como error.
    let skippedAssignments = 0
    const validator = new UploadValidator()

    for (let i = 2; i <= sheet.rowCount; i++) {
      if (onlyRowsSet && !onlyRowsSet.has(i)) continue
      const row         = sheet.getRow(i)
      const studentName = getCellValue(row, colStudentName).trim()
      const rawDate     = getCellValue(row, colDate).trim()
      const instructor  = getCellValue(row, colInstructor).trim()

      if (!studentName && !rawDate && !instructor) continue // fila vacía, no contar
      if (/assignments/i.test(studentName)) { skippedAssignments++; continue }
      // Celda con fecha real de Excel → getCellValue ya devolvió ISO; texto → solo MM/DD/YYYY.
      const dateCellValue = colDate ? row.getCell(colDate).value : null
      const dateOfBtw = dateCellValue instanceof Date ? rawDate : parseDate(rawDate)
      validator.context(i, [studentName, instructor].filter(Boolean).join(' · '))
      validator.required('Student Name', studentName, i, colStudentName)
      validator.date('Date of BTW', rawDate, dateOfBtw, i, colDate)
      validator.required('Instructor', instructor, i, colInstructor)
      if (validator.rowFailed(i)) continue
      if (!dateOfBtw) continue // ya validado arriba (queda registrado como error); acota el tipo a string

      payloads.push({
        student_name:         studentName,
        student_phone_number: getCellValue(row, colPhone) || null,
        type:                 getCellValue(row, colType) || null,
        package:              getCellValue(row, colPackage) || null,
        date_of_btw:          dateOfBtw,
        btw_start_time:       getCellTimeValue(row, colStartTime) || null,
        btw_end_time:         getCellTimeValue(row, colEndTime) || null,
        number_of_hours:      parseNumber(getCellValue(row, colHours)),
        instructor,
        status:               getCellValue(row, colStatus) || null,
        location:             getCellValue(row, colLocation) || null,
        student_notes:        getCellValue(row, colNotes) || null,
      })
    }

    const validation = validator.result() // filas con error: NO se importan, se devuelven al front

    if (payloads.length === 0) return { inserted: 0, updated: 0, skipped, skipped_assignments: skippedAssignments, duplicates_in_file: 0, validation }

    // ── 2. Composite key helper ──────────────────────────────────────────────
    const rowKey = (s: string, d: string, t: string | null | undefined, ins: string, st: string | null | undefined) =>
      `${s}|${d}|${t ?? ''}|${ins}|${(st ?? '').toLowerCase()}`

    // ── 3. Deduplicate rows within the file (last occurrence wins) ────────────
    const dedupMap = new Map<string, Partial<InstructorPayroll>>()
    for (const p of payloads) {
      const k = rowKey(p.student_name!, p.date_of_btw!, p.btw_start_time, p.instructor!, p.status)
      if (dedupMap.has(k)) {
        console.warn(`[InstructorPayroll] DUPLICADO en archivo → student="${p.student_name}" date="${p.date_of_btw}" start="${p.btw_start_time}" instructor="${p.instructor}" status="${p.status}"`)
      }
      dedupMap.set(k, p)
    }
    const uniquePayloads = Array.from(dedupMap.values())
    const duplicates_in_file = payloads.length - uniquePayloads.length
    if (duplicates_in_file > 0) console.warn(`[InstructorPayroll] Total duplicados en archivo: ${duplicates_in_file}`)
    console.log(`[InstructorPayroll] Resumen parse → total filas data: ${payloads.length + skipped}, válidas: ${payloads.length}, skipped: ${skipped}, duplicados: ${duplicates_in_file}, a guardar: ${uniquePayloads.length}`)

    // ── 4. One query to fetch existing records in the date range ──────────────
    const dates    = uniquePayloads.map(p => p.date_of_btw!).sort()
    const minDate  = dates[0]
    const maxDate  = dates[dates.length - 1]

    const existingRows = await this.repo.find({
      where: { date_of_btw: Between(minDate, maxDate) },
      select: ['id', 'student_name', 'date_of_btw', 'btw_start_time', 'instructor', 'status'],
    })

    const existingMap = new Map<string, string>() // key → id
    for (const r of existingRows) {
      existingMap.set(rowKey(r.student_name, r.date_of_btw, r.btw_start_time, r.instructor, r.status), r.id)
    }

    // ── 5. Split into inserts and updates ─────────────────────────────────────
    const toInsert: Partial<InstructorPayroll>[] = []
    const toUpdate: Partial<InstructorPayroll>[] = []

    for (const p of uniquePayloads) {
      const existingId = existingMap.get(rowKey(p.student_name!, p.date_of_btw!, p.btw_start_time, p.instructor!, p.status))
      if (existingId) {
        toUpdate.push({ id: existingId, ...p })
      } else {
        toInsert.push(p)
      }
    }

    // ── 6. Bulk save in chunks of 200 ─────────────────────────────────────────
    const CHUNK = 200        // inserts: una consulta multi-fila por bloque
    const CHUNK_UPDATE = 50  // updates: TypeORM hace un UPDATE por fila; bloques chicos = progreso más fino
    let savedCount = 0
    onProgress?.({ phase: 'saving', done: 0, total: toInsert.length + toUpdate.length, inserted: toInsert.length, updated: toUpdate.length, skipped })
    for (let i = 0; i < toInsert.length; i += CHUNK) {
      const batch = toInsert.slice(i, i + CHUNK)
      await this.repo.save(batch.map(p => this.repo.create(p)))
      savedCount += batch.length
      onProgress?.({ done: savedCount })
    }
    for (let i = 0; i < toUpdate.length; i += CHUNK_UPDATE) {
      const batch = toUpdate.slice(i, i + CHUNK_UPDATE)
      await this.repo.save(batch as InstructorPayroll[])
      savedCount += batch.length
      onProgress?.({ done: savedCount })
    }

    return { inserted: toInsert.length, updated: toUpdate.length, skipped, skipped_assignments: skippedAssignments, duplicates_in_file, validation }
  }

  // ── Query ──────────────────────────────────────────────────────────────────

  async findAll(filters: {
    start_date?: string
    end_date?: string
    instructor?: string
    status?: string
    page?: number
    limit?: number
  }) {
    const { start_date, end_date, instructor, status, page = 1, limit = 100 } = filters

    const qb = this.repo.createQueryBuilder('ip').orderBy('ip.date_of_btw', 'DESC').addOrderBy('ip.btw_start_time', 'ASC')

    if (start_date) qb.andWhere('ip.date_of_btw >= :start_date', { start_date })
    if (end_date)   qb.andWhere('ip.date_of_btw <= :end_date', { end_date })
    if (instructor) qb.andWhere('ip.instructor ILIKE :instructor', { instructor: `%${instructor}%` })
    if (status)     qb.andWhere('ip.status ILIKE :status', { status: `%${status}%` })

    qb.skip((page - 1) * limit).take(limit)

    const [data, total] = await qb.getManyAndCount()

    // Resuelve employee_number por (instructor, date_of_btw) contra el
    // historial de danubenet_history — no se usa danubanet_name_1/2 del
    // empleado. Sin registro de historial que contenga la fecha = sin match.
    const danubenetIndex = await this.danubenetHistory.buildIndex()
    const dataWithMatch = data.map((row) => ({
      ...row,
      employee_number: this.danubenetHistory.resolveEmployeeNumber(danubenetIndex, row.instructor, row.date_of_btw),
    }))

    return { total, page, limit, data: dataWithMatch }
  }

  // ── Edición / eliminación puntual ──────────────────────────────────────────
  update(id: string, body: Record<string, any>) {
    return updateRecord(this.repo, id, body, EDITABLE_FIELDS)
  }

  remove(id: string) {
    return deleteRecord(this.repo, id)
  }
}
