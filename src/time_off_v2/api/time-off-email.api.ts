// [2026-11-19 | Javier] Cliente del recurso /time-off-email del email_service (flujo NUEVO del TOR).
// Independiente de TimeOffApiClient (/sending-email, flujo original).
export type TimeOffEmailTemplate = 'staff_submitted' | 'coordinator_created' | 'management_created' | 'hr_created' | 'created_notification'
  | 'time_off_staff_stage1_approved'
  | 'time_off_staff_stage1_rejected'
  | 'time_off_staff_stage2_approved'
  | 'time_off_staff_stage2_rejected'
  | 'time_off_staff_cancelled'
  | 'time_off_approver_stage1_approved'
  | 'time_off_approver_stage1_rejected'
  | 'time_off_approver_stage2_approved'
  | 'time_off_approver_stage2_rejected';

/** Etiqueta del asunto del correo (STAFF, COORDINATOR, MANAGEMENT, HR, TOR LIST). */
export type TimeOffAudience = 'staff' | 'coordinator' | 'management' | 'hr' | 'tor_list';

export interface TimeOffRecipientObj {
  employee_number?: string;
  name?: string;
  last_name?: string;
  nova_email?: string;
}

export interface TimeOffEmailResponse {
  success: boolean;
  templateName: string;
  subject: string;
  total: number;
}

export class TimeOffEmailApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {
    this.baseUrl = (process.env.EMAIL_SERVICE_BASE || '').replace(/\/+$/, '') + '/time-off-email';
    this.apiKey = process.env.EMAIL_SERVICE_API_KEY || '';
    this.timeoutMs = Number(process.env.EMAIL_SERVICE_TIMEOUT_MS ?? 15000);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${res.statusText} – ${text}`);
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Destinatarios como correos planos. */
  sendByEmails(dto: { recipients: string[]; templateName: TimeOffEmailTemplate; formData: unknown; subject?: string; audience?: TimeOffAudience; reopened?: boolean }) {
    return this.post<TimeOffEmailResponse>('/send-by-emails', dto);
  }

  /** Destinatarios como objetos de empleado. */
  sendByObjects(dto: { recipientsObjects: TimeOffRecipientObj[]; templateName: TimeOffEmailTemplate; formData: unknown; subject?: string; audience?: TimeOffAudience; reopened?: boolean }) {
    return this.post<TimeOffEmailResponse>('/send-by-objects', dto);
  }
}
