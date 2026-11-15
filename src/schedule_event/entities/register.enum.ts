/* src\schedule_event\entities\register.enum.ts */
export enum RegisterEnum {
  WORK_SHIFT = 'Work Shift',
  TIME_OFF_REQUEST = 'Time Off Request',
  TIME_OFF_RECOVERY = 'Time Off Recovery',
  EXTRA_HOURS = 'Extra Hours',
  LUNCH = 'Lunch',
  OFF = 'Off',
  ABSENCE = 'Absence',
  HOLIDAY_WORK = 'Holiday Work',
}

export const ABSENCE_REASONS = [
  'No Internet',
  'Power Outage',
  'Illness',
  'Medical Emergency',
  'Family Emergency',
] as const;

export type AbsenceReason = typeof ABSENCE_REASONS[number];