// Catálogo de documentos del empleado para el PDF (espejo de nova-one-frontend/src/utils/EmployeeFile/employeeFileDocuments.js).
// Cada archivo vive en S3 como Employees/<employee_number>/<file>; el empleado trae una bandera booleana
// <file sin extensión>url. El PDF solo indica si está archivado (no incluye los archivos).
export const EMPLOYEE_DOCUMENTS: { group: string; label: string; file: string }[] = [
  // [2026-12-07 | Javier] Recent photo comentado: ya no se usa.
  // { group: 'Documents', label: 'Recent photo', file: 'recentphoto.png' },
  { group: 'Documents', label: 'Bachelor degree', file: 'bachellordegree.pdf' },
  { group: 'Documents', label: 'Resume', file: 'resume.pdf' },
  { group: 'Documents', label: 'ID', file: 'id.pdf' },
  { group: 'Documents', label: 'Passport', file: 'passport.pdf' },
  { group: 'Documents', label: 'SSN', file: 'ssn.pdf' },
  { group: 'Documents', label: 'Tax certificate', file: 'tax_certificate.pdf' },
  { group: 'Documents', label: 'Bank certificate', file: 'bank_certificate.pdf' },
  { group: 'Documents', label: 'Work authorization', file: 'work_authorization.pdf' },
  { group: 'Documents', label: 'W4', file: 'w4.pdf' },
  { group: 'Documents', label: 'W9', file: 'w9.pdf' },
  { group: 'Documents', label: 'I-9', file: 'i9.pdf' },
  { group: 'Documents', label: 'IL', file: 'il.pdf' },
  { group: 'Documents', label: 'Invoice example', file: 'invoice_example.pdf' },
  { group: 'Documents', label: 'W-8BEN', file: 'w8ben.pdf' },
  { group: 'Documents', label: 'Service Agreement', file: 'contrato_ps.pdf' },
  { group: 'Documents', label: 'Confidentiality Agreement', file: 'acuerdo_conf.pdf' },
  { group: 'Policies & Training', label: 'Employee Handbook', file: 'employee_handbook.pdf' },
  { group: 'Policies & Training', label: 'Acknowledgement of handbook', file: 'acknowledgement_of_handbook.pdf' },
  { group: 'Policies & Training', label: 'Code of discipline', file: 'code_of_discipline_policy.pdf' },
  { group: 'Policies & Training', label: 'Dress code', file: 'dress_code_policy.pdf' },
  { group: 'Policies & Training', label: 'Dress code video', file: 'dress_code_policy_video.mp4' },
  { group: 'Policies & Training', label: 'Sales enrollment', file: 'sales_enrollment_policy.pdf' },
  { group: 'Policies & Training', label: 'Attendance', file: 'attendance_policy.pdf' },
  { group: 'Policies & Training', label: 'Advances and loan', file: 'advances_and_loan_policy.pdf' },
  { group: 'Policies & Training', label: 'No show and late cancellation', file: 'no_show_and_late_cancellation.pdf' },
  { group: 'Policies & Training', label: 'Sexual harassment training video', file: 'sexual_harassment_training_video.mp4' },
  { group: 'Policies & Training', label: 'Sexual harassment training acknowledgement', file: 'sexual_harassment_training_acknowledgement.pdf' },
  { group: 'Policies & Training', label: 'Time Clock Wizard video', file: 'time_clock_wizard_video.mp4' },
  { group: 'Policies & Training', label: 'Timekeeping', file: 'timekeeping_policy.pdf' },
  { group: 'Policies & Training', label: 'Remote staff working', file: 'remote_staff_working_policy.pdf' },
  { group: 'Policies & Training', label: 'Cash handling', file: 'cash_handling_policy.pdf' },
  { group: 'Policies & Training', label: 'Acknowledgement invoice submission', file: 'acknowledgement_invoice_submission.pdf' },
  { group: 'Policies & Training', label: 'Vehicle use and care', file: 'vehicle_use_and_care.pdf' },
];

/** Bandera "archivado": booleana o texto no vacío (contrato_ps / acuerdo_conf se guardan como texto en Nova One). */
export const isOnFile = (v: unknown): boolean =>
  v === true || (typeof v === 'string' && !['', 'false', '0', 'False'].includes(v.trim()));
