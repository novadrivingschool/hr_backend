import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Employee } from 'src/employees/entities/employee.entity';
import { TimeOffRequest } from '../time_off_request/entities/time_off_request.entity';
import { StatusEnum } from '../time_off_request/enums';
import { TOR_RULES } from './tor-approvers.service';
import { resolveTorNotificationTargets } from './tor-notification-targets';

const norm = (s: unknown) => String(s ?? '').toLowerCase().trim().replace(/\s+/g, ' ');
const toArray = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);

/** Quién es el usuario que actúa, según POSITION + DEPTO + lista «TOR notifications». */
export interface TorActor {
  employee_number: string;
  email: string; // nova_email en minúsculas (para no mandarle a quien actúa un correo de aprobador)
  fullName: string;
  departments: string[];
  isCoordinator: boolean;
  isManagement: boolean;
  isHrCoordinator: boolean; // POSITION Coordinator + DEPTO RRHH
  inTorList: boolean;
  /** Aprobador final: Management o Coordinator + RRHH. Ve todos los deptos y puede usar el ATAJO. */
  isFinal: boolean;
}

/** Qué puede hacer un actor con UN TOR concreto (lo calcula el backend; el frontend solo lo pinta). */
export interface TorPermissions {
  isOwner: boolean;
  /** Etapa que está esperando decisión (1 = Coordinator/lista, 2 = aprobador final) o null si ya no está Pending. */
  pendingStage: 1 | 2 | null;
  canStage1: boolean;
  canStage2: boolean;
  /** Aprobar/rechazar ahora: etapa 1 pendiente → etapa 1 o ATAJO; etapa 2 pendiente → solo aprobador final. */
  canDecide: boolean;
  canCancel: boolean;
  canReopen: boolean;
}

/**
 * [2026-11-19 | Javier] Regla ÚNICA de autorización del flujo nuevo del TOR (ver «Propuesta TOR» en Permissions Mapping).
 *   · Etapa 1: Coordinator (POSITION) o miembro de la lista «TOR notifications», SIEMPRE con algún DEPTO en común con el empleado.
 *   · Etapa 2: Management (POSITION) o Coordinator + DEPTO RRHH. Ven todos los deptos y pueden saltar la etapa 1 (ATAJO).
 *   · Nadie decide sobre su propio TOR. Cualquier otro usuario solo ve los TOR de su depto, sin acciones.
 *   · Cancelar: el empleado solo si está Pending; un aprobador (etapa 1 o 2) si está Pending o Approved.
 *   · Reabrir: un aprobador, desde Not Approved o Cancelled.
 */
@Injectable()
export class TorAccessService {
  private readonly logger = new Logger(TorAccessService.name);

  constructor(@InjectRepository(Employee) private readonly employeeRepo: Repository<Employee>) { }

  async getActor(employeeNumber: string): Promise<TorActor | null> {
    const number = String(employeeNumber ?? '').trim();
    if (!number) return null;

    const emp = await this.employeeRepo.findOne({ where: { employee_number: number } as any });
    if (!emp || norm((emp as any).status) !== 'active') return null;

    const positions = [(emp as any).position, ...toArray((emp as any).multi_position)].map(norm).filter(Boolean);
    const departments = toArray((emp as any).multi_department).map((d) => d.trim()).filter(Boolean);
    const deptsNorm = departments.map(norm);

    const isCoordinator = positions.includes(norm(TOR_RULES.coordinatorPosition));
    const isManagement = TOR_RULES.managementPositions.some((p) => positions.includes(norm(p)));
    const inHrDept = TOR_RULES.hrDepartments.some((d) => deptsNorm.includes(norm(d)));
    const isHrCoordinator = isCoordinator && inHrDept;

    const registered = await resolveTorNotificationTargets('hr');
    const inTorList = registered.numbers.includes(number);

    return {
      employee_number: number,
      email: String((emp as any).nova_email ?? '').trim().toLowerCase(),
      fullName: `${(emp as any).name ?? ''} ${(emp as any).last_name ?? ''}`.trim() || number,
      departments,
      isCoordinator,
      isManagement,
      isHrCoordinator,
      inTorList,
      isFinal: isManagement || isHrCoordinator,
    };
  }

  /** Deptos que el actor puede VER: `[]` = todos (aprobador final); si no, los suyos. Sin deptos → `null` (no ve nada). */
  visibleDepartments(actor: TorActor): string[] | null {
    if (actor.isFinal) return [];
    return actor.departments.length ? actor.departments : null;
  }

  permissionsFor(actor: TorActor, tor: TimeOffRequest): TorPermissions {
    const owner = String(tor.employee_data?.employee_number ?? '');
    const isOwner = owner !== '' && owner === actor.employee_number;

    const torDepts = toArray(tor.employee_data?.multi_department).map(norm);
    const shares = actor.departments.map(norm).some((d) => torDepts.includes(d));

    const stage1Done = tor.coordinator_approval?.approved === true;
    const pending = tor.status === StatusEnum.Pending;
    const pendingStage: 1 | 2 | null = pending ? (stage1Done ? 2 : 1) : null;

    const canStage1 = !isOwner && ((actor.isCoordinator && shares) || (actor.inTorList && shares));
    const canStage2 = !isOwner && actor.isFinal;
    const isApprover = canStage1 || canStage2;

    const canDecide = pendingStage === 1 ? canStage1 || canStage2 : pendingStage === 2 ? canStage2 : false;

    const canCancel =
      (isOwner && tor.status === StatusEnum.Pending) ||
      (isApprover && (tor.status === StatusEnum.Pending || tor.status === StatusEnum.Approved));
    const canReopen = isApprover && (tor.status === StatusEnum.NotApproved || tor.status === StatusEnum.Cancelled);

    return { isOwner, pendingStage, canStage1, canStage2, canDecide, canCancel, canReopen };
  }
}
