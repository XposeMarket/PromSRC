/**
 * API plugins: a connector manifest with one `api` block (data, not code)
 * becomes a working `connector_<id>_api_request` tool. No index.js, no
 * per-endpoint tools. This module is pure (no registry/runtime imports) so the
 * descriptor schema, tool contracts and credential binding can all share it.
 *
 * Trust model:
 * - The manifest says where requests may go (`baseUrl` + optional `bases`) and
 *   how the key is sent (`auth`, a fixed list of styles; no header templates).
 * - Every API host must also be in `permissions.network.hosts`, enforced again
 *   at request time by the plugin permission manifest.
 * - When the owner saves the key on the secure card, the binding records
 *   `apiPluginPin()`. If the hosts or auth style change later, the key stops
 *   working until the owner saves it again (an edited file cannot redirect it).
 */
import crypto from 'node:crypto';
import net from 'node:net';
import { z } from 'zod';
import { isLocalHostname } from '../../tools/outbound-url-guard.js';

export const API_PLUGIN_BINDING = 'api-plugin';
/** Plain lowercase id: `connector_<id>_api_request` must match the method policy regex. */
export const API_PLUGIN_ID = /^[a-z][a-z0-9]{1,31}$/;
export const API_AUTH_STYLES = ['bearer', 'key', 'token', 'header'] as const;
export type ApiAuthStyle = typeof API_AUTH_STYLES[number];
export const API_REQUEST_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const DEFAULT_API_BASE = 'default';

const MAX_PATH_CHARS = 2000;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const BASE_NAME = /^[a-z][a-z0-9_]{0,23}$/;
const RESERVED_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'host', 'content-length',
  'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'x-forwarded-for', 'x-forwarded-host', 'forwarded',
]);

export function apiPluginToolName(id: string): string {
  return `connector_${id}_api_request`;
}

/** Relative provider paths only: no scheme, host, traversal, whitespace, or control chars. */
export function validateConnectorApiPath(path: unknown): string | null {
  const value = typeof path === 'string' ? path.trim() : '';
  if (!value) return 'path is required.';
  if (!value.startsWith('/') || value.startsWith('//')) return 'path must be a relative API path starting with a single /.';
  if (/[\s\x00-\x1f\\@]/.test(value) || /:\/\//.test(value)) return 'path must not contain whitespace, backslashes, @, control characters, or a URL scheme.';
  for (const seg of value.split('?')[0].split('/')) {
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { return 'path has invalid percent-encoding.'; }
    // Encoded dots/slashes (.%2e, %2e%2e%2f) are normalized by URL parsers and servers into traversal.
    if (/^%2e/i.test(seg) || decoded.split(/[\\/]/).some((part) => part === '.' || part === '..')) return 'path must not contain . or .. segments.';
  }
  if (value.length > MAX_PATH_CHARS) return `path must be ${MAX_PATH_CHARS} characters or fewer.`;
  return null;
}

/** Stripe-style form flattening: {a:{b:1}, c:[x,y]} -> a[b]=1&c[0]=x&c[1]=y */
export function encodeFormBody(body: unknown): string {
  const params = new URLSearchParams();
  const walk = (value: unknown, key: string) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) { value.forEach((v, i) => walk(v, `${key}[${i}]`)); return; }
    if (typeof value === 'object') { for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, key ? `${key}[${k}]` : k); return; }
    params.append(key, String(value));
  };
  walk(body, '');
  return params.toString();
}

/**
 * A base URL must be exactly `https://<public dns name>[/path]`: no port,
 * credentials, query, fragment, IP literal or local name, already canonical
 * (lowercase host, no trailing slash) so the pinned value is unambiguous.
 */
export function canonicalApiBase(raw: unknown): string | null {
  const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!value || value.length > 300) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null;
  const host = url.hostname;
  if (!host.includes('.') || net.isIP(host.replace(/^\[|\]$/g, '')) || isLocalHostname(host)) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname && (!/^(\/[A-Za-z0-9._~-]+)+$/.test(pathname) || pathname.split('/').some((seg) => seg === '.' || seg === '..'))) return null;
  const canonical = `https://${host}${pathname}`;
  return canonical === value ? canonical : null;
}

const baseUrl = z.string().refine((v) => canonicalApiBase(v) !== null, 'must be https://<public host>[/path] with no port, query, credentials, IP address or trailing slash (lowercase host)');

function isDenyRule(rule: string): boolean {
  const match = /^(\*|GET|HEAD|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9._~\-/*{}:]*)$/.exec(rule.trim());
  return Boolean(match && !match[2].includes('//') && match[2].length <= 300);
}

export const ApiPluginSpecSchema = z.object({
  /** Default base URL; request paths are appended verbatim. */
  baseUrl,
  auth: z.object({
    style: z.enum(API_AUTH_STYLES),
    /** Setup field holding the key (always `apiKey` for created plugins). */
    field: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/),
    /** Header name, only for style "header" (e.g. X-API-Key, or Authorization for a raw key). */
    header: z.string().regex(HEADER_NAME).optional(),
  }).strict()
    .refine((a) => (a.style === 'header') === Boolean(a.header), 'auth.header is required for style "header" and not allowed otherwise')
    .refine((a) => !a.header || a.header.toLowerCase() === 'authorization' || !RESERVED_HEADERS.has(a.header.toLowerCase()), 'auth.header cannot be a reserved header'),
  /** One GET that needs the key. Verification requires it to FAIL without the key and succeed with it. */
  check: z.string().refine((v) => validateConnectorApiPath(v) === null, 'must be a relative path such as /v1/me'),
  /** Extra named hosts (e.g. { "uploads": "https://uploads.example.com" }). Same key, same rules. */
  bases: z.record(baseUrl).refine((b) => Object.keys(b).length <= 4 && Object.keys(b).every((k) => BASE_NAME.test(k) && k !== DEFAULT_API_BASE), 'up to 4 bases with lowercase names other than "default"').optional(),
  /** Static, non-secret headers (e.g. Notion-Version). */
  headers: z.record(z.string().max(200).regex(/^[\x20-\x7e]*$/)).refine((h) => Object.keys(h).length <= 10 && Object.keys(h).every((k) => HEADER_NAME.test(k) && !RESERVED_HEADERS.has(k.toLowerCase())), 'up to 10 non-reserved header names').optional(),
  /** Blocked requests, "METHOD /path" with * for one segment and a trailing /** for any suffix. */
  deny: z.array(z.string().refine(isDenyRule, 'deny rules look like "POST /v1/projects/*/keys" or "* /admin/**"')).max(50).optional(),
  body: z.enum(['json', 'form']).optional(),
  /** Official API reference (shown to the model). */
  docs: z.string().url().refine((v) => v.startsWith('https://'), 'docs must be an https URL').optional(),
}).strict()
  .refine((s) => !s.auth.header || !Object.keys(s.headers || {}).some((k) => k.toLowerCase() === s.auth.header!.toLowerCase()), 'headers cannot override the auth header');

export type ApiPluginSpec = z.infer<typeof ApiPluginSpecSchema>;

/** Named base URLs, default first. */
export function apiPluginBases(spec: Pick<ApiPluginSpec, 'baseUrl' | 'bases'>): Record<string, string> {
  return { [DEFAULT_API_BASE]: spec.baseUrl, ...(spec.bases || {}) };
}

export function apiPluginHosts(spec: Pick<ApiPluginSpec, 'baseUrl' | 'bases'>): string[] {
  return [...new Set(Object.values(apiPluginBases(spec)).map((base) => new URL(base).hostname))].sort();
}

/** Fingerprint of everything that decides where the key goes and how it is sent. */
export function apiPluginPin(spec: Pick<ApiPluginSpec, 'baseUrl' | 'bases' | 'auth'>): string {
  const canonical = JSON.stringify({
    v: 1,
    bases: Object.entries(apiPluginBases(spec)).sort(([a], [b]) => a.localeCompare(b)),
    auth: [spec.auth.style, spec.auth.field, String(spec.auth.header || '').toLowerCase()],
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/** Cross-field rules a valid `api` block needs from the rest of the manifest. */
export function apiPluginDescriptorIssues(descriptor: {
  id?: string; kind?: string; api?: ApiPluginSpec; runtime?: { entrypoint?: string; setupEntrypoint?: string };
  permissions?: { network?: { hosts?: string[]; allowWildcardHosts?: boolean }; secrets?: string[] };
  setup?: { authType?: string; fields?: Array<{ key: string }> };
}): string[] {
  const spec = descriptor.api;
  if (!spec) return [];
  const issues: string[] = [];
  if (descriptor.kind !== 'connector') issues.push('api: only connector plugins can declare an api block');
  // Manifest-only: a hand-written runtime could read the key without the host pin.
  if (descriptor.runtime?.entrypoint || descriptor.runtime?.setupEntrypoint) issues.push('api: plugins with runtime code (entrypoint) cannot declare an api block');
  if (!API_PLUGIN_ID.test(String(descriptor.id || ''))) issues.push('api: plugin id must be 2-32 lowercase letters/digits starting with a letter');
  const allowed = descriptor.permissions?.network?.hosts || [];
  if (allowed.includes('*')) issues.push('api: permissions.network.hosts cannot use a wildcard');
  const missing = apiPluginHosts(spec).filter((host) => !allowed.some((h) => h.toLowerCase() === host));
  if (missing.length) issues.push(`api: permissions.network.hosts must list ${missing.join(', ')}`);
  if (!descriptor.permissions?.secrets?.includes(spec.auth.field)) issues.push(`api: permissions.secrets must include "${spec.auth.field}"`);
  if (descriptor.setup?.authType !== 'api_key' || !descriptor.setup.fields?.some((field) => field.key === spec.auth.field)) {
    issues.push(`api: setup must be authType "api_key" with a "${spec.auth.field}" field`);
  }
  return issues;
}

/** Clean common paste artifacts (whitespace, wrapping quotes, a repeated scheme). Empty = unusable. */
export function normalizeApiKey(raw: unknown, style: ApiAuthStyle): string {
  let key = String(raw ?? '').trim().replace(/^["']|["']$/g, '').trim();
  const scheme = style === 'bearer' ? 'Bearer' : style === 'key' ? 'Key' : style === 'token' ? 'Token' : '';
  if (scheme && key.toLowerCase().startsWith(`${scheme.toLowerCase()} `)) key = key.slice(scheme.length).trim();
  // Real API keys are long; very short values cannot be scrubbed from output without mangling it.
  return key.length >= 8 && /^[\x21-\x7e]+$/.test(key) ? key : '';
}

export function apiAuthHeader(auth: ApiPluginSpec['auth'], key: string): [string, string] {
  switch (auth.style) {
    case 'bearer': return ['Authorization', `Bearer ${key}`];
    case 'key': return ['Authorization', `Key ${key}`];
    case 'token': return ['Authorization', `Token ${key}`];
    default: return [auth.header!, key];
  }
}

function denyPattern(pattern: string): RegExp {
  const trimmed = pattern.replace(/\/+$/, '') || '/';
  const anySuffix = trimmed.endsWith('/**');
  const core = anySuffix ? trimmed.slice(0, -3) : trimmed;
  const body = core.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return new RegExp(`^${body}${anySuffix ? '(?:/.*)?' : ''}$`, 'i');
}

/**
 * The deny rule a request matches, if any. The path is normalized the way
 * servers commonly do (decoded, repeated/trailing slashes collapsed,
 * case-insensitive) so encoding tricks cannot slip past a rule. An
 * undecodable path counts as blocked.
 */
export function deniedApiRule(spec: Pick<ApiPluginSpec, 'deny'>, method: string, path: string): string | undefined {
  const rules = spec.deny || [];
  if (!rules.length) return undefined;
  let normalized: string;
  try { normalized = decodeURIComponent(path.split('?')[0]); } catch { return 'undecodable path'; }
  normalized = normalized.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const upper = method.toUpperCase();
  for (const rule of rules) {
    const [ruleMethod, pattern] = rule.trim().split(/\s+/, 2);
    if (ruleMethod !== '*' && ruleMethod !== upper) continue;
    if (denyPattern(pattern).test(normalized)) return rule.trim();
  }
  return undefined;
}
