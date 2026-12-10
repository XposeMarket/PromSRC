import { isPureSecretMask, normalizePastedApiKey } from './api-key-normalize';

export interface OpenAIKeyCheckResult { success: boolean; models: string[]; error?: string }

/**
 * Verify an OpenAI API key against `${endpoint}/models` and list its models.
 * Backs Settings → OpenAI API "Test Connection" / "Refresh Models" (the route
 * those buttons call was missing, so every key reported "Connection failed").
 * A blank or masked `pasted` value falls back to `storedKey` (already resolved).
 */
export async function checkOpenAIApiKey(input: {
  pasted?: unknown;
  storedKey?: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<OpenAIKeyCheckResult> {
  let apiKey = normalizePastedApiKey(String(input.pasted ?? ''));
  if (!apiKey || isPureSecretMask(apiKey)) apiKey = String(input.storedKey || '').trim();
  if (!apiKey) return { success: false, models: [], error: 'Paste an OpenAI API key first (starts with sk-).' };
  if (apiKey.startsWith('sk-ant-')) return { success: false, models: [], error: 'That is an Anthropic key. Add it under Anthropic instead.' };
  const endpoint = String(input.endpoint || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const doFetch = input.fetchImpl || fetch;
  try {
    const response = await doFetch(`${endpoint}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = String(((await response.json()) as any)?.error?.message || ''); } catch { /* non-JSON body */ }
      const reason = response.status === 401
        ? 'OpenAI rejected the key (401). Check that you copied the whole key and that it is not revoked.'
        : response.status === 429
          ? 'OpenAI returned 429: the key works but has no quota or credits left.'
          : `OpenAI returned ${response.status}.`;
      return { success: false, models: [], error: detail ? `${reason} ${detail}`.slice(0, 400) : reason };
    }
    const data: any = await response.json();
    const models = (Array.isArray(data?.data) ? data.data : [])
      .map((m: any) => String(m?.id || '').trim())
      .filter(Boolean)
      .sort();
    return { success: true, models };
  } catch (err: any) {
    return { success: false, models: [], error: err?.name === 'TimeoutError' ? 'OpenAI did not respond within 15s.' : (err?.message || String(err)) };
  }
}
