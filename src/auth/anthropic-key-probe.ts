import { ANTHROPIC_API_BASE, ANTHROPIC_API_VERSION } from './anthropic-oauth';
import { detectApiKeyProvider } from './api-key-normalize';

export type AnthropicKeyAuthType = 'api_key' | 'setup_token';
export interface AnthropicKeyProbeResult { authType?: AnthropicKeyAuthType; error?: string }

/**
 * Decide how an Anthropic credential authenticates. Known prefixes answer
 * offline (sk-ant-api* = x-api-key, sk-ant-oat* = Bearer). Anything else is
 * not rejected by its prefix: Anthropic has shipped keys that do not start
 * with sk-ant- (a plan-issued "sk-user-..." key was refused as "Invalid token
 * format" on 2026-12-09), so ask the API which auth style accepts it.
 * 401/403 means "not this style"; any other answer (200, 429, 400, 5xx)
 * means the credential authenticated.
 */
export async function resolveAnthropicKeyAuthType(
  token: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; baseUrl?: string } = {},
): Promise<AnthropicKeyProbeResult> {
  const key = String(token || '').trim();
  if (!key) return { error: 'Token is empty.' };
  if (key.startsWith('sk-ant-oat')) return { authType: 'setup_token' };
  if (key.startsWith('sk-ant-api')) return { authType: 'api_key' };
  const other = detectApiKeyProvider(key);
  if (other === 'xai' || other === 'google') {
    return { error: `That looks like a${other === 'xai' ? 'n xAI' : ' Google'} key. Add it under that provider instead.` };
  }

  const doFetch = opts.fetchImpl || fetch;
  const url = `${String(opts.baseUrl || ANTHROPIC_API_BASE).replace(/\/+$/, '')}/v1/models?limit=1`;
  const attempts: Array<{ authType: AnthropicKeyAuthType; headers: Record<string, string> }> = [
    { authType: 'api_key', headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_API_VERSION } },
    { authType: 'setup_token', headers: { Authorization: `Bearer ${key}`, 'anthropic-version': ANTHROPIC_API_VERSION, 'anthropic-beta': 'oauth-2025-04-20' } },
  ];
  const rejected: number[] = [];
  for (const attempt of attempts) {
    try {
      const res = await doFetch(url, { headers: attempt.headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
      if (res.status === 401 || res.status === 403) { rejected.push(res.status); continue; }
      return { authType: attempt.authType };
    } catch (err: any) {
      const msg = err?.name === 'TimeoutError' ? 'Anthropic did not respond within 15s' : (err?.message || String(err));
      return { error: `Could not check the key with Anthropic: ${msg}. Try again.` };
    }
  }
  const hint = other === 'openai' ? ' If this key came from OpenAI or ChatGPT, add it under OpenAI API instead.' : '';
  return { error: `Anthropic rejected this key (${rejected.join('/')}) as both an API key and a subscription token. Check that you copied the whole key and that it is active.${hint}` };
}
