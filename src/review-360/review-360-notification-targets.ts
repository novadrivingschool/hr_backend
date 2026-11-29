import axios from 'axios';
import { Review360RecipientObj } from './api/review-360-email.api';

/**
 * [2026-11-29 | Javier] Destinatarios registrados en Nova One > Employees > Employees settings > 360.
 * Nunca lanza: si nova-one no responde devuelve listas vacías y el 360 se guarda igual (el aviso es best-effort).
 */
export async function resolveReview360NotificationTargets(): Promise<{ numbers: string[]; objects: Review360RecipientObj[] }> {
  const nova = (process.env.NOVA_ONE_API ?? '').trim().replace(/\/+$/, '');
  if (!nova) {
    console.error('[resolveReview360NotificationTargets] NOVA_ONE_API is not configured');
    return { numbers: [], objects: [] };
  }
  try {
    const resp = await axios.get(`${nova}/notification-targets/review-360`, { timeout: 7000, proxy: false });
    const data = resp.data?.data ?? resp.data ?? {};
    const objects: Review360RecipientObj[] = Array.isArray(data.recipientsObjects) ? data.recipientsObjects : [];
    const numbers: string[] = Array.isArray(data.recipients)
      ? data.recipients.map(String)
      : objects.map((o) => String(o.employee_number ?? '')).filter(Boolean);
    console.log(`[resolveReview360NotificationTargets] -> ${numbers.length} recipient(s)`);
    return { numbers, objects };
  } catch (err: any) {
    const detail = err?.response ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}` : (err?.code || err?.message || String(err));
    console.error(`[resolveReview360NotificationTargets] failed against ${nova}/notification-targets/review-360: ${detail}`);
    return { numbers: [], objects: [] };
  }
}
