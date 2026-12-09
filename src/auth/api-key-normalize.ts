/**
 * Normalize an API key the user pasted into a Settings field.
 *
 * Phones and copy buttons routinely add things that are not part of the key:
 * surrounding quotes, a trailing newline, a soft line break in the middle of a
 * long key, a zero-width space, an `OPENAI_API_KEY=` / `export X=` prefix from
 * a .env file, or a `Bearer ` prefix copied from a curl example. Settings fields
 * also show a stored key as the mask "••••••••"; pasting at the end of that mask
 * used to save "••••••••sk-..." verbatim. Provider keys never contain
 * whitespace, quotes or mask bullets, so stripping them is lossless.
 *
 * References (`vault:...`, `env:...`) and a pure mask ("••••••••", meaning
 * "keep the stored key") are returned unchanged.
 */
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const MASK_CHARS = /^[•●∙·*]+/;
const PURE_MASK = /^[•●∙·]+$/;
// Only names that look like a secret variable, so a base64 key ending in "=" is never cut.
const ENV_ASSIGNMENT = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET)\s*[=:]\s*(?=\S)/i;
const HEADER_PREFIX = /^(?:x-api-key|authorization)\s*:\s*/i;
const BEARER_PREFIX = /^bearer\s+/i;
const QUOTES = /^["'`\u201C\u201D\u2018\u2019]+|["'`\u201C\u201D\u2018\u2019;,]+$/g;

export function isPureSecretMask(value: unknown): boolean {
  return typeof value === 'string' && PURE_MASK.test(value.trim());
}

export function normalizePastedApiKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let value = raw.replace(ZERO_WIDTH, '').trim();
  if (!value) return '';
  if (/^(?:vault|env):/.test(value) || PURE_MASK.test(value)) return value;

  // Peel wrappers until nothing changes: quotes around an env line, an env
  // line around a Bearer header, and so on.
  for (let i = 0; i < 4; i += 1) {
    const before = value;
    value = value.replace(QUOTES, '').trim();
    value = value.replace(ENV_ASSIGNMENT, '').trim();
    value = value.replace(HEADER_PREFIX, '').trim();
    value = value.replace(BEARER_PREFIX, '').trim();
    if (value === before) break;
  }

  // Mask left in the field + pasted key: keep only the pasted key.
  const unmasked = value.replace(MASK_CHARS, '');
  if (unmasked && unmasked !== value) value = unmasked;

  // Keys never contain whitespace; phones insert soft breaks in long strings.
  return value.replace(/\s+/g, '');
}

/** Detect which provider a pasted key belongs to, for clearer errors. */
export function detectApiKeyProvider(value: string): 'anthropic' | 'openai' | 'xai' | 'google' | null {
  const key = String(value || '');
  if (key.startsWith('sk-ant-')) return 'anthropic';
  if (key.startsWith('xai-')) return 'xai';
  if (key.startsWith('AIza')) return 'google';
  if (key.startsWith('sk-')) return 'openai';
  return null;
}

/**
 * Normalize every `api_key` in an incoming llm settings payload (top-level per
 * provider and per account). Returns a deep copy; the input is not mutated.
 */
export function normalizeLlmApiKeys<T>(llm: T): T {
  if (!llm || typeof llm !== 'object') return llm;
  const out: any = JSON.parse(JSON.stringify(llm));
  const providers = out.providers && typeof out.providers === 'object' && !Array.isArray(out.providers) ? out.providers : {};
  for (const providerCfg of Object.values<any>(providers)) {
    if (!providerCfg || typeof providerCfg !== 'object' || Array.isArray(providerCfg)) continue;
    if (typeof providerCfg.api_key === 'string') providerCfg.api_key = normalizePastedApiKey(providerCfg.api_key);
    const accounts = providerCfg.accounts;
    if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) continue;
    for (const account of Object.values<any>(accounts)) {
      if (account && typeof account === 'object' && typeof account.api_key === 'string') {
        account.api_key = normalizePastedApiKey(account.api_key);
      }
    }
  }
  return out;
}
