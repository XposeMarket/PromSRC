import { ANTHROPIC_API_BASE, ANTHROPIC_API_VERSION } from './anthropic-oauth';
import { detectApiKeyProvider } from './api-key-normalize';

export type AnthropicKeyAuthType = 'api_key' | 'setup_token';
export interface AnthropicKeyProbeResult { authType?: AnthropicKeyAuthType; error?: string }

// Prefixes only OpenAI issues. "sk-user-..." is NOT here: Anthropic has issued
// plan keys with that prefix.
const OPENAI_ONLY_PREFIX = /^sk-(?:proj|svcacct|admin)-/;

function discardBody(res: Response): void {
  try { void res.body?.cancel?.().catch?.(() => {}); } catch { /* already consumed */ }
}

/**
 * Decide how an Anthropic credential authenticates. Known prefixes answer
 * offline (sk-ant-api* = x-api-key, sk-ant-oat* = Bearer). Anything else is
 * not rejected by its prefix: Anthropic has shipped keys that do not start
 * with sk-ant-api/oat (a plan-issued "sk-user-..." key was refused as "Invalid
 * token format" on 2026-12-09), so ask the API which auth style accepts it.
 * 2xx or 429 (rate limited, so the credential authenticated) = this style;
 * 401/403 = not this style, try the next; anything else (5xx, 529, 408, 400,
 * 404, network) = Anthropic could not tell us, so nothing is saved.
 */
export async function resolveAnthropicKeyAuthType(
  token: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; baseUrl?: string } = {},
): Promise<AnthropicKeyProbeResult> {
  const key = String(token || '').trim();
  if (!key) return { error: 'Token is empty.' };
  if (key.startsWith('sk-ant-oat')) return { authType: 'setup_token' };
  if (key.startsWith('sk-ant-api')) return { authType: 'api_key' };
  const openAIHint = ' If this key came from OpenAI or ChatGPT, add it under OpenAI API instead.';
  if (OPENAI_ONLY_PREFIX.test(key)) return { error: `That looks like an OpenAI key, not an Anthropic key.${openAIHint}` };
  const other = detectApiKeyProvider(key);
  if (other === 'xai' || other === 'google') {
    return { error: `That looks like a${other === 'xai' ? 'n xAI' : ' Google'} key. Add it under that provider instead.` };
  }

  const doFetch = opts.fetchImpl || fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const url = `${String(opts.baseUrl || ANTHROPIC_API_BASE).replace(/\/+$/, '')}/v1/models?limit=1`;
  const attempts: Array<{ authType: AnthropicKeyAuthType; headers: Record<string, string> }> = [
    { authType: 'api_key', headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_API_VERSION } },
    { authType: 'setup_token', headers: { Authorization: `Bearer ${key}`, 'anthropic-version': ANTHROPIC_API_VERSION, 'anthropic-beta': 'oauth-2025-04-20' } },
  ];
  const rejected: number[] = [];
  for (const attempt of attempts) {
    let res: Response;
    try {
      res = await doFetch(url, { headers: attempt.headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err: any) {
      const msg = err?.name === 'TimeoutError' ? `Anthropic did not respond within ${timeoutMs / 1000}s` : (err?.message || String(err));
      return { error: `Could not check the key with Anthropic: ${msg}. Try again.` };
    }
    discardBody(res);
    if ((res.status >= 200 && res.status < 300) || res.status === 429) return { authType: attempt.authType };
    if (res.status === 401 || res.status === 403) { rejected.push(res.status); continue; }
    const unavailable = res.status >= 500 || res.status === 408;
    return { error: unavailable
      ? `Anthropic is unavailable right now (HTTP ${res.status}). Try again in a minute.`
      : `Anthropic could not verify this key (HTTP ${res.status}), so it was not saved. Check that you copied the whole key and that it is active.` };
  }
  const hint = other === 'openai' ? openAIHint : '';
  return { error: `Anthropic rejected this key (${rejected.join('/')}) as both an API key and a subscription token. Check that you copied the whole key and that it is active.${hint}` };
}
