import { buildSnapshot, classifyUpdate, isIgnoredField, isTrackedTable, toDateOnly } from './schedule-audit.helpers';

describe('schedule-audit.helpers', () => {
  describe('buildSnapshot', () => {
    it('convierte Date a ISO y reemplaza la relacion schedule por schedule_id', () => {
      const snapshot = buildSnapshot({
        id: 7,
        register: 'Work Shift',
        start: new Date('2026-11-10T14:00:00.000Z'),
        schedule: { id: 3, employee_number: '1001', events: [] },
        notes: undefined,
      });

      expect(snapshot).toEqual({
        id: 7,
        register: 'Work Shift',
        start: '2026-11-10T14:00:00.000Z',
        schedule_id: 3,
      });
    });

    it('deja schedule_id en null si la relacion viene vacia', () => {
      expect(buildSnapshot({ id: 1, schedule: null })).toEqual({ id: 1, schedule_id: null });
    });

    it('devuelve objeto vacio ante entradas no validas', () => {
      expect(buildSnapshot(null)).toEqual({});
      expect(buildSnapshot('x')).toEqual({});
    });
  });

  describe('toDateOnly', () => {
    it('extrae YYYY-MM-DD de fechas y timestamps', () => {
      expect(toDateOnly('2026-11-10')).toBe('2026-11-10');
      expect(toDateOnly('2026-11-10T14:00:00.000Z')).toBe('2026-11-10');
    });

    it('devuelve null si no es una fecha', () => {
      expect(toDateOnly(null)).toBeNull();
      expect(toDateOnly('hoy')).toBeNull();
      expect(toDateOnly(20261110)).toBeNull();
    });
  });

  describe('classifyUpdate', () => {
    const approval = { approved_by: 'X', employee_number: '1', approved_at: 't' };

    it('UPDATE cuando cambia cualquier campo que no sea de aprobacion', () => {
      expect(classifyUpdate(['start', 'end'], {}, {})).toBe('UPDATE');
      expect(classifyUpdate(['approval_1', 'notes'], {}, { approval_1: approval })).toBe('UPDATE');
    });

    it('APPROVE cuando solo cambian aprobaciones y aumentan', () => {
      expect(classifyUpdate(['approval_1'], { approval_1: null }, { approval_1: approval })).toBe('APPROVE');
      expect(
        classifyUpdate(['approval_2'], { approval_1: approval, approval_2: null }, { approval_1: approval, approval_2: approval }),
      ).toBe('APPROVE');
    });

    it('UNAPPROVE cuando solo cambian aprobaciones y disminuyen', () => {
      expect(classifyUpdate(['approval_1'], { approval_1: approval }, { approval_1: null })).toBe('UNAPPROVE');
    });

    it('UPDATE si no hay cambios o el conteo de aprobaciones no varia', () => {
      expect(classifyUpdate([], null, null)).toBe('UPDATE');
      expect(classifyUpdate(['approval_1'], { approval_1: approval }, { approval_1: { ...approval, approved_by: 'Y' } })).toBe('UPDATE');
    });
  });

  describe('tablas y campos', () => {
    it('solo audita schedule_event y fixed_schedule', () => {
      expect(isTrackedTable('schedule_event')).toBe(true);
      expect(isTrackedTable('fixed_schedule')).toBe(true);
      expect(isTrackedTable('schedule_audit_log')).toBe(false);
      expect(isTrackedTable('employee_schedule')).toBe(false);
    });

    it('ignora campos que cambian siempre', () => {
      expect(isIgnoredField('updated_at')).toBe(true);
      expect(isIgnoredField('created_at')).toBe(true);
      expect(isIgnoredField('start')).toBe(false);
    });
  });
});
