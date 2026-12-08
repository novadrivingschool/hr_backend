import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Employee } from 'src/employees/entities/employee.entity';
import { TimeOffRecipientObj } from './api/time-off-email.api';

/**
 * [2026-11-19 | Javier] Reglas del flujo NUEVO del TOR (ver documentación «Propuesta TOR» en Permissions Mapping).
 * Los nombres son del catálogo; si cambian, se ajustan solo aquí.
 */
export const TOR_RULES = {
  coordinatorPosition: 'Coordinator',
  /** POSITION del aprobador final «Management» (decisión abierta de la documentación: confirmar el nombre exacto). */
  managementPositions: ['Management', 'Manager'],
  /** DEPTO de RRHH: el Coordinator de este depto es aprobador final. */
  hrDepartments: ['Human Resources Department'],
};

const norm = (s: string) => (s ?? '').toLowerCase().trim().replace(/\s+/g, ' ');

export interface TorApprovers {
  coordinators: TimeOffRecipientObj[]; // POSITION Coordinator + algún DEPTO en común con el empleado
  management: TimeOffRecipientObj[];   // POSITION Management (todos los deptos)
  hrCoordinators: TimeOffRecipientObj[]; // POSITION Coordinator + DEPTO RRHH
}

@Injectable()
export class TorApproversService {
  private readonly logger = new Logger(TorApproversService.name);

  constructor(@InjectRepository(Employee) private readonly employeeRepo: Repository<Employee>) { }

  /** Empleados ACTIVOS con la POSITION dada (campo `position` o cualquier elemento de `multi_position`) y, opcionalmente, algún DEPTO de la lista. */
  private async find(positions: string[], departments?: string[]): Promise<TimeOffRecipientObj[]> {
    const positionsNorm = positions.map(norm);
    const qb = this.employeeRepo
      .createQueryBuilder('e')
      // OJO: 'e.id' (PK) es obligatorio en el select. Sin la PK, TypeORM getMany() agrupa todas las filas en UNA sola entidad
      // y solo regresaba un coordinator por depto (los demás nunca recibían correo).
      .select(['e.id', 'e.employee_number', 'e.name', 'e.last_name', 'e.nova_email'])
      .where(`TRIM(LOWER(e.status)) = 'active'`)
      .andWhere(`NULLIF(TRIM(e.nova_email), '') IS NOT NULL`)
      .andWhere(
        `(
          regexp_replace(TRIM(LOWER(e.position)), '\\s+', ' ', 'g') IN (:...positionsNorm)
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(e.multi_position::jsonb) = 'array' THEN e.multi_position::jsonb ELSE '[]'::jsonb END
            ) AS p(val)
            WHERE regexp_replace(TRIM(LOWER(p.val)), '\\s+', ' ', 'g') IN (:...positionsNorm)
          )
        )`,
        { positionsNorm },
      );

    if (departments) {
      const deptsNorm = departments.map(norm).filter(Boolean);
      if (!deptsNorm.length) return [];
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(e.multi_department::jsonb) = 'array' THEN e.multi_department::jsonb ELSE '[]'::jsonb END
          ) AS d(val)
          WHERE regexp_replace(TRIM(LOWER(d.val)), '\\s+', ' ', 'g') IN (:...deptsNorm)
        )`,
        { deptsNorm },
      );
    }

    const rows = await qb.getMany();
    return rows.map((r) => ({
      employee_number: r.employee_number,
      name: r.name,
      last_name: r.last_name,
      nova_email: r.nova_email,
    }));
  }

  /**
   * De la lista «TOR notifications», solo quienes comparten algún DEPTO con el solicitante (los DEPTOS actuales del empleado en `multi_department`).
   * Misma regla que la etapa 1 de tor-access: un miembro de la lista solo actúa (y solo se le avisa) por los TOR de su DEPTO.
   * Si falla la consulta o el solicitante no tiene DEPTO, devuelve [] (no se avisa a toda la lista por error).
   */
  async filterByDepartments(list: TimeOffRecipientObj[], departments: string[]): Promise<TimeOffRecipientObj[]> {
    const deptsNorm = (departments ?? []).map(norm).filter(Boolean);
    const numbers = [...new Set(list.map((o) => String(o.employee_number ?? '')).filter(Boolean))];
    if (!deptsNorm.length || !numbers.length) return [];
    try {
      const rows = await this.employeeRepo
        .createQueryBuilder('e')
        .select(['e.id', 'e.employee_number', 'e.multi_department'])
        .where('e.employee_number IN (:...numbers)', { numbers })
        .getMany();
      const toArr = (v: unknown): string[] => {
        if (Array.isArray(v)) return v.map(String);
        if (typeof v === 'string' && v.trim().startsWith('[')) { try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : []; } catch { return []; } }
        return v ? [String(v)] : [];
      };
      const allowed = new Set(
        rows.filter((r) => toArr((r as any).multi_department).map(norm).some((d) => deptsNorm.includes(d))).map((r) => String(r.employee_number)),
      );
      return list.filter((o) => allowed.has(String(o.employee_number ?? '')));
    } catch (err: any) {
      this.logger.warn(`[filterByDepartments] failed: ${err?.message}`);
      return [];
    }
  }

  /** Aprobadores a avisar al CREAR un TOR del empleado con esos departamentos. Nunca lanza. */
  async resolveForCreate(employeeDepartments: string[]): Promise<TorApprovers> {
    const safe = async (label: string, fn: () => Promise<TimeOffRecipientObj[]>) => {
      try {
        return await fn();
      } catch (err: any) {
        this.logger.warn(`[resolveForCreate] ${label} failed: ${err?.message}`);
        return [] as TimeOffRecipientObj[];
      }
    };
    const [coordinators, management, hrCoordinators] = await Promise.all([
      safe('coordinators', () => this.find([TOR_RULES.coordinatorPosition], employeeDepartments)),
      safe('management', () => this.find(TOR_RULES.managementPositions)),
      safe('hrCoordinators', () => this.find([TOR_RULES.coordinatorPosition], TOR_RULES.hrDepartments)),
    ]);
    this.logger.log(`[resolveForCreate] coordinators=${coordinators.length} management=${management.length} hrCoordinators=${hrCoordinators.length}`);
    return { coordinators, management, hrCoordinators };
  }
}
