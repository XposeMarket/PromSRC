/**
 * Normalize an API key the user pasted into a Settings field.
 *
 * Phones and copy buttons routinely add things that are not part of the key:
 * surrounding quotes, a trailing newline, a soft line break in the middle of a
 * long key, a zero-width space, an `OPENAI_API_KEY=` / `export X=` prefix from
 * a .env file, or a `Bearer ` prefix copied from a curl example. Settings fields
 * also show a stored key as the mask "••••••••"; pasting at the end of that mask
 * used to save "••••••••sk-..." verbatim.
 *
 * The full clean-up (normalizePastedApiKey) is only safe for providers whose
 * key format is known (no whitespace, quotes, colons or "=" inside the key).
 * Custom / OpenAI-compatible / local endpoints accept arbitrary secrets, so
 * they get the lossless subset only (normalizePastedSecret).
 *
 * References (`vault:...`, `env:...`) and a pure mask ("••••••••", meaning
 * "keep the stored key") are returned unchanged.
 */
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const MASK_CHARS = /^[•●∙·*]+/;
// The UI-generated mask only uses bullets, never "*".
const UI_MASK_PREFIX = /^[•●]+(?=\S)/;
const PURE_MASK = /^[•●∙·]+$/;
// Only shell/.env style names (OPENAI_API_KEY=, export ANTHROPIC_API_KEY=), so a
// base64 key ending in "=" or a "name:value" secret is never cut.
const ENV_ASSIGNMENT = /^(?:export\s+)?[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET)\s*=\s*(?=\S)/;
const HEADER_PREFIX = /^(?:x-api-key|authorization)\s*:\s*/i;
const BEARER_PREFIX = /^bearer\s+/i;
const QUOTES = /^["'`\u201C\u201D\u2018\u2019]+|["'`\u201C\u201D\u2018\u2019;,]+$/g;
const MATCHING_QUOTES: Array<[string, string]> = [['"', '"'], ["'", "'"], ['`', '`'], ['\u201C', '\u201D'], ['\u2018', '\u2019']];

/** Providers whose key format is known, so the full paste clean-up is lossless. */
export const KNOWN_KEY_PROVIDERS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'xai', 'gemini', 'perplexity', 'openai_codex']);

export function isPureSecretMask(value: unknown): boolean {
  return typeof value === 'string' && PURE_MASK.test(value.trim());
}

function isReference(value: string): boolean {
  return /^(?:vault|env):/.test(value) || PURE_MASK.test(value);
}

/**
 * Lossless clean-up for secrets of unknown format (custom / local endpoints):
 * trim, drop zero-width characters, one pair of matching surrounding quotes,
 * and a leading UI mask ("••••") left in the field before a paste.
 */
export function normalizePastedSecret(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let value = raw.replace(ZERO_WIDTH, '').trim();
  if (!value || isReference(value)) return value;
  for (const [open, close] of MATCHING_QUOTES) {
    if (value.length >= 2 && value.startsWith(open) && value.endsWith(close)) {
      value = value.slice(open.length, value.length - close.length).trim();
      break;
    }
  }
  return value.replace(UI_MASK_PREFIX, '');
}

/** Full clean-up for keys of known providers (Anthropic, OpenAI, xAI, ...). */
export function normalizePastedApiKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let value = raw.replace(ZERO_WIDTH, '').trim();
  if (!value) return '';
  if (isReference(value)) return value;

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
 * provider and per account): full clean-up for known providers, lossless
 * clean-up for everything else. Returns a deep copy; the input is not mutated.
 */
export function normalizeLlmApiKeys<T>(llm: T): T {
  if (!llm || typeof llm !== 'object') return llm;
  const out: any = JSON.parse(JSON.stringify(llm));
  const providers = out.providers && typeof out.providers === 'object' && !Array.isArray(out.providers) ? out.providers : {};
  for (const [providerId, providerCfg] of Object.entries<any>(providers)) {
    if (!providerCfg || typeof providerCfg !== 'object' || Array.isArray(providerCfg)) continue;
    const normalize = KNOWN_KEY_PROVIDERS.has(providerId) ? normalizePastedApiKey : normalizePastedSecret;
    if (typeof providerCfg.api_key === 'string') providerCfg.api_key = normalize(providerCfg.api_key);
    const accounts = providerCfg.accounts;
    if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) continue;
    for (const account of Object.values<any>(accounts)) {
      if (account && typeof account === 'object' && typeof account.api_key === 'string') {
        account.api_key = normalize(account.api_key);
      }
    }
  }
  return out;
}
