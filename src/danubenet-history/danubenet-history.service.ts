import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { DanubenetHistory } from './entities/danubenet-history.entity';

/** employee_number resuelto para un danubenet_name, indexado por nombre normalizado. */
export type DanubenetIndex = Map<string, DanubenetHistory[]>;

export interface ResolveOptions {
  /** Habilita el match "Nombre Apellido" ~ "A., Nombre" (solo para mapping; payroll no lo usa). */
  allowInitialMatch?: boolean;
}

@Injectable()
export class DanubenetHistoryService {
  constructor(
    @InjectRepository(DanubenetHistory)
    private readonly repo: Repository<DanubenetHistory>,
  ) {}

  /**
   * Normalización tolerante: lowercase y solo alfanuméricos, para que
   * variantes de puntuación/espacios del Excel ("Suarez Petit, Wilmer J"
   * vs "Suarez Petit Wilmer J.") matcheen igual. Misma regla que
   * normalize_danubenet_name en nova-one-backend (catálogo) — mantener en sync.
   */
  private normalize(name: string | null | undefined): string {
    return String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  /**
   * Llave alterna independiente del ORDEN de las palabras: "Buddy  Bell" y
   * "Bell, Buddy" dan la misma llave. Se separa por espacios/comas, se limpia
   * cada token (apóstrofes, puntos, etc.), se descartan vacíos y se ordenan.
   * Solo se usa como fallback cuando el match exacto de `normalize` falla,
   * así el comportamiento previo no cambia.
   */
  private normalizeUnordered(name: string | null | undefined): string {
    const tokens = String(name ?? '')
      .toLowerCase()
      .split(/[\s,]+/)
      .map((t) => t.replace(/[^a-z0-9]/g, ''))
      .filter(Boolean)
      .sort();
    return tokens.length ? `~${tokens.join(' ')}` : '';
  }

  /** Normalización pública (misma regla que el índice) para comparar nicknames/nombres. */
  normalizeKey(name: string | null | undefined): string {
    return this.normalize(name);
  }

  /** Historial de danubenet names de varios empleados (más reciente primero). */
  async findByEmployees(employeeNumbers: string[]): Promise<DanubenetHistory[]> {
    if (!employeeNumbers.length) return [];
    return this.repo.find({
      where: { employee_number: In(employeeNumbers) },
      order: { start_date: 'DESC' },
    });
  }

  /**
   * Tramos cuyo danubenet_name contiene `term` (comparación normalizada, tolera
   * puntuación/espacios). La tabla es chica, se filtra en memoria.
   */
  async searchByName(term: string): Promise<DanubenetHistory[]> {
    const key = this.normalize(term);
    if (!key) return [];
    const rows = await this.repo.find();
    return rows.filter((r) => this.normalize(r.danubenet_name).includes(key));
  }

  /** Tramo vigente en `date` entre las filas de UN empleado (el de start_date más reciente). */
  pickAt(rows: DanubenetHistory[], date: string | null | undefined): DanubenetHistory | null {
    if (!date) return null;
    const hits = rows.filter((r) => r.start_date <= date && (!r.end_date || r.end_date >= date));
    hits.sort((a, b) => (a.start_date < b.start_date ? 1 : -1));
    return hits[0] ?? null;
  }

  /**
   * Trae TODO el historial y arma un índice en memoria por danubenet_name
   * normalizado. Se llama una sola vez por request (no por fila) — el
   * volumen esperado de danubenet_history es bajo (altas/bajas manuales de
   * empleados), a diferencia de las tablas de payroll que pueden tener
   * decenas de miles de filas por rango de fechas.
   */
  async buildIndex(): Promise<DanubenetIndex> {
    const rows = await this.repo.find();
    const index: DanubenetIndex = new Map();
    for (const row of rows) {
      const key = this.normalize(row.danubenet_name);
      if (!key) continue;
      const list = index.get(key) ?? [];
      list.push(row);
      index.set(key, list);
    }
    return index;
  }

  /**
   * Resuelve el employee_number dueño de `danubenetName` en la fecha
   * `date` (YYYY-MM-DD), buscando el tramo de danubenet_history cuyo rango
   * [start_date, end_date|indefinido] contiene esa fecha. Si no hay ningún
   * tramo que la contenga, devuelve null — sin fallback a otro campo.
   */
  resolveEmployeeNumber(
    index: DanubenetIndex,
    danubenetName: string,
    date: string,
    opts?: ResolveOptions,
  ): string | null {
    return this.resolveSegment(index, danubenetName, date, opts)?.employee_number ?? null;
  }

  /**
   * Igual que resolveEmployeeNumber pero devuelve el TRAMO completo (fila de
   * danubenet_history) que resolvió, no solo el employee_number — necesario
   * cuando además de saber DE QUIÉN es un registro hace falta saber A QUÉ
   * tramo administrativo pertenece (ej: un mismo empleado puede tener el
   * mismo danubenet_name en 2+ tramos no contiguos, y el resumen de
   * Instructor/Teacher los muestra como filas separadas).
   */
  resolveSegment(
    index: DanubenetIndex,
    danubenetName: string,
    date: string,
    opts?: ResolveOptions,
  ): DanubenetHistory | null {
    const key = this.normalize(danubenetName);
    if (!key || !date) return null;

    const inRange = (r: DanubenetHistory) =>
      r.start_date <= date && (!r.end_date || r.end_date >= date);

    // 1) match exacto normalizado (comportamiento previo)
    const exact = index.get(key)?.find(inRange);
    if (exact) return exact;

    // 2) fallback: mismas palabras en otro orden ("Buddy Bell" ~ "Bell, Buddy")
    // (el índice sigue indexado solo por `normalize`; el volumen de
    // danubenet_history es bajo, así que el barrido solo ocurre si el exacto falló)
    const unorderedKey = this.normalizeUnordered(danubenetName);
    if (unorderedKey) {
      for (const list of index.values()) {
        const hit = list.find(
          (r) => inRange(r) && this.normalizeUnordered(r.danubenet_name) === unorderedKey,
        );
        if (hit) return hit;
      }
    }

    // 3) opt-in: "Miguel Campos" (Excel) ~ "C., Miguel" / "Miguel, C." (historial)
    if (opts?.allowInitialMatch) return this.resolveByInitial(index, danubenetName, inRange);
    return null;
  }

  /**
   * Explica POR QUÉ un (nombre, fecha) no resolvió, para el reporte de
   * omitidos. Distingue "el nombre no existe en danubenet_history" de "existe
   * pero ningún tramo cubre esa fecha" (con los rangos a la vista).
   */
  diagnose(index: DanubenetIndex, danubenetName: string, date: string, opts?: ResolveOptions): string {
    const key = this.normalize(danubenetName);
    const unorderedKey = this.normalizeUnordered(danubenetName);
    const initialKeys = opts?.allowInitialMatch ? this.initialKeysOfFullName(danubenetName) : new Set<string>();

    const related: DanubenetHistory[] = [];
    for (const list of index.values()) {
      for (const r of list) {
        if (
          this.normalize(r.danubenet_name) === key ||
          (unorderedKey && this.normalizeUnordered(r.danubenet_name) === unorderedKey) ||
          initialKeys.has(this.initialKeyOfHistoryName(r.danubenet_name) ?? '')
        ) {
          related.push(r);
        }
      }
    }
    if (related.length === 0) return 'Name not found in danubenet_history (no entry matches this name)';

    const ranges = related
      .map((r) => `"${r.danubenet_name}" → employee ${r.employee_number} (${r.start_date} to ${r.end_date ?? 'open'})`)
      .join('; ');
    const inRange = related.filter((r) => r.start_date <= date && (!r.end_date || r.end_date >= date));
    const employees = new Set(inRange.map((r) => r.employee_number));
    if (employees.size > 1) return `Ambiguous: several employees share this name on ${date}: ${ranges}`;
    return `Name found in danubenet_history but no assignment covers ${date}: ${ranges}`;
  }

  /**
   * Parsea un danubenet_name con formato "inicial + nombre" ("C., Miguel",
   * "Miguel, C.", "A ,. Pedro", "P. , Angel"). La inicial es el ÚNICO token de
   * 1 letra y puede ir antes o después del nombre. Devuelve `inicial nombre…`
   * o null si el nombre no tiene ese formato.
   */
  private initialKeyOfHistoryName(name: string | null | undefined): string | null {
    const tokens = this.tokenize(name);
    const initials = tokens.filter((t) => t.length === 1);
    const rest = tokens.filter((t) => t.length > 1);
    if (initials.length !== 1 || rest.length === 0) return null;
    return `${initials[0]} ${rest.join(' ')}`;
  }

  /**
   * Llaves candidatas "inicial-del-apellido nombre" a partir de un nombre
   * completo del Excel. Con coma se asume "Apellido, Nombre"; sin coma se
   * prueba cada corte nombre|apellido ("Jose Luis Perez" → "Jose|Luis Perez",
   * "Jose Luis|Perez"), usando la inicial del primer y del último token del
   * apellido ("Miguel De La Cruz" → d/c).
   */
  private initialKeysOfFullName(name: string): Set<string> {
    const keys = new Set<string>();
    const add = (first: string[], last: string[]) => {
      if (!first.length || !last.length) return;
      for (const l of new Set([last[0], last[last.length - 1]])) {
        keys.add(`${l[0]} ${first.join(' ')}`);
      }
    };

    if (name.includes(',')) {
      const [lastPart, ...firstParts] = name.split(',');
      add(this.tokenize(firstParts.join(' ')), this.tokenize(lastPart));
      return keys;
    }
    const tokens = this.tokenize(name);
    for (let k = 1; k < tokens.length; k++) add(tokens.slice(0, k), tokens.slice(k));
    return keys;
  }

  private tokenize(name: string | null | undefined): string[] {
    return String(name ?? '')
      .toLowerCase()
      .split(/[\s,.]+/)
      .map((t) => t.replace(/[^a-z0-9]/g, ''))
      .filter(Boolean);
  }

  /**
   * Match por inicial. Solo acepta el resultado si TODOS los tramos vigentes
   * que coinciden pertenecen al MISMO empleado: dos "C., Miguel" activos el
   * mismo día (Miguel Campos y Miguel Castro) es ambiguo → null, para no
   * asignar la ruta (y el pago) al instructor equivocado.
   */
  private resolveByInitial(
    index: DanubenetIndex,
    danubenetName: string,
    inRange: (r: DanubenetHistory) => boolean,
  ): DanubenetHistory | null {
    const candidates = this.initialKeysOfFullName(danubenetName);
    if (candidates.size === 0) return null;

    const hits: DanubenetHistory[] = [];
    for (const list of index.values()) {
      for (const r of list) {
        if (!inRange(r)) continue;
        const key = this.initialKeyOfHistoryName(r.danubenet_name);
        if (key && candidates.has(key)) hits.push(r);
      }
    }
    if (hits.length === 0) return null;

    const employees = new Set(hits.map((h) => h.employee_number));
    if (employees.size > 1) {
      console.warn(
        `⚠️ Ambiguous initial match for "${danubenetName}": ${Array.from(employees).join(', ')} — skipped`,
      );
      return null;
    }
    hits.sort((x, y) => (x.start_date < y.start_date ? 1 : -1));
    return hits[0];
  }
}
