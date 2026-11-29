// [2026-11-29 | Javier] Cliente del recurso /review-360-email del email_service (aviso de nuevo rate del 360).
export type Review360Event = 'created' | 'rate_updated';

export interface Review360RecipientObj {
  employee_number?: string;
  name?: string;
  last_name?: string;
  nova_email?: string;
}

export interface Review360EmailResponse {
  success: boolean;
  subject: string;
  total: number;
}

export class Review360EmailApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {
    this.baseUrl = (process.env.EMAIL_SERVICE_BASE || '').replace(/\/+$/, '') + '/review-360-email';
    this.apiKey = process.env.EMAIL_SERVICE_API_KEY || '';
    this.timeoutMs = Number(process.env.EMAIL_SERVICE_TIMEOUT_MS ?? 15000);
  }

  /** Destinatarios como objetos de empleado (lista «360»). */
  async sendByObjects(dto: { recipientsObjects: Review360RecipientObj[]; event: Review360Event; formData: unknown; subject?: string }): Promise<Review360EmailResponse> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/send-by-objects`, {
        method: 'POST',
        headers,
        body: JSON.stringify(dto),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${res.statusText} – ${text}`);
      }
      return (await res.json()) as Review360EmailResponse;
    } finally {
      clearTimeout(timer);
    }
  }
}
