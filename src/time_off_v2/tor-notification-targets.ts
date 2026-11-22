import axios from 'axios';
import { TimeOffRecipientObj } from './api/time-off-email.api';

/**
 * [2026-11-19 | Javier] Destinatarios registrados en Nova One > Employees > Employees settings > TOR notifications.
 * Nunca lanza: si nova-one no responde devuelve listas vacías y el flujo sigue con el resto de destinatarios.
 */
export async function resolveTorNotificationTargets(
  stage: string = 'hr',
): Promise<{ numbers: string[]; objects: TimeOffRecipientObj[] }> {
  const nova = (process.env.NOVA_ONE_API ?? '').trim().replace(/\/+$/, '');
  if (!nova) {
    console.error('[resolveTorNotificationTargets] NOVA_ONE_API is not configured');
    return { numbers: [], objects: [] };
  }
  try {
    const resp = await axios.get(`${nova}/notification-targets/tor`, { params: { stage }, timeout: 7000, proxy: false });
    const data = resp.data?.data ?? resp.data ?? {};
    const objects: TimeOffRecipientObj[] = Array.isArray(data.recipientsObjects) ? data.recipientsObjects : [];
    const numbers: string[] = Array.isArray(data.recipients)
      ? data.recipients.map(String)
      : objects.map((o) => String(o.employee_number ?? '')).filter(Boolean);
    console.log(`[resolveTorNotificationTargets] stage='${stage}' -> ${numbers.length} recipient(s)`);
    return { numbers, objects };
  } catch (err: any) {
    const detail = err?.response ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}` : (err?.code || err?.message || String(err));
    console.error(`[resolveTorNotificationTargets] failed against ${nova}/notification-targets/tor: ${detail}`);
    return { numbers: [], objects: [] };
  }
}
