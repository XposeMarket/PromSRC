/**
 * Runtime for manifest-only API plugins: registers one `connector_<id>_api_request`
 * tool per connector manifest with an `api` block, executes requests, and checks
 * a saved key (the check path must FAIL without the key and pass with it).
 *
 * The key is read server-side through the normal credential path, sent only to
 * the manifest's approved https hosts (public addresses only, redirects never
 * followed), and scrubbed from anything returned to the model.
 */
import { jobStatusPath, jobWaitParameter, readJobStatus } from './remote-job-wait.js';
import { getConfig } from '../../config/config.js';
import { boundPluginCredentialPin } from '../../connections/plugin-credential-binding.js';
import { pluginCredentialState } from '../../security/plugin-credential-state.js';
import { assertPublicUrl, OutboundUrlBlockedError, type OutboundGuardOptions } from '../../tools/outbound-url-guard.js';
import { assertCurrentPluginPermission, assertPluginPermission } from '../permission-manifest.js';
import type { PrometheusExtensionTool, PrometheusToolExecutionResult } from '../runtime-api.js';
import type { ExtensionDescriptor, LoadedExtensionDescriptor } from '../types.js';
import {
  API_REQUEST_METHODS, DEFAULT_API_BASE, apiAuthHeader, apiPluginBases, apiPluginHosts, apiPluginPin,
  apiPluginToolName, deniedApiRule, encodeFormBody, normalizeApiKey, validateConnectorApiPath,
} from './api-spec.js';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_RESULT_CHARS = 60_000;
const MAX_BODY_CHARS = 200_000;

export type ApiPluginDescriptor = Pick<ExtensionDescriptor, 'id' | 'name' | 'api' | 'permissions'>;

/** Network seam. Production uses global fetch + DNS; tests inject stubs. */
export interface ApiPluginTransport {
  fetchImpl?: typeof fetch;
  lookup?: OutboundGuardOptions['lookup'];
  allowPrivate?: boolean;
}
let defaultTransport: ApiPluginTransport = {};
export function setApiPluginTransportForTests(transport: ApiPluginTransport): void { defaultTransport = transport; }

/** Minimal registry surface (avoids a static import cycle with runtime-registry). */
interface ApiPluginRegistry {
  getTool(name: string): unknown;
  getConnector(id: string): unknown;
  registerTool(extensionId: string, tool: PrometheusExtensionTool): void;
  registerConnector(extensionId: string, connector: { id: string; name: string; authType?: string; toolNames?: string[]; isConnected?: () => boolean; hasCredentials?: () => boolean; describeStatus?: () => string }): void;
}

const ok = (result: string): PrometheusToolExecutionResult => ({ result, error: false });
const fail = (result: string): PrometheusToolExecutionResult => ({ result, error: true });

function scrub(text: string, key: string): string {
  if (!key) return text;
  let out = text.split(key).join('[redacted]');
  const encoded = encodeURIComponent(key);
  if (encoded !== key) out = out.split(encoded).join('[redacted]');
  return out;
}

async function send(url: string, init: RequestInit, transport: ApiPluginTransport): Promise<Response> {
  await assertPublicUrl(url, { lookup: transport.lookup, allowPrivate: transport.allowPrivate });
  const fetchImpl = transport.fetchImpl ?? fetch;
  return fetchImpl(url, { ...init, redirect: 'manual', signal: init.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

async function discard(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* ignore */ }
}

async function readBounded(res: Response): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const text = await res.text().catch(() => '');
    return { text: text.slice(0, MAX_RESPONSE_BYTES), truncated: text.length > MAX_RESPONSE_BYTES };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const room = MAX_RESPONSE_BYTES - total;
    if (value.byteLength > room) {
      chunks.push(value.subarray(0, room));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

function displayName(descriptor: ApiPluginDescriptor): string {
  return descriptor.name || descriptor.id;
}

/** Fold a `query` object into the path's query string. */
export function withQuery(path: string, query: unknown): { path?: string; error?: string } {
  if (query === undefined || query === null) return { path };
  if (typeof query !== 'object' || Array.isArray(query)) return { error: 'query must be an object of name: value pairs.' };
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(name, typeof item === 'object' ? JSON.stringify(item) : String(item));
  }
  const encoded = params.toString();
  return { path: encoded ? `${path}${path.includes('?') ? '&' : '?'}${encoded}` : path };
}

/** Run one request for an API plugin with an already-resolved key. */
export async function executeApiPluginRequest(
  descriptor: ApiPluginDescriptor,
  rawKey: string,
  args: Record<string, unknown> | undefined,
  transport: ApiPluginTransport = defaultTransport,
  cancellation?: AbortSignal,
): Promise<PrometheusToolExecutionResult> {
  const method = String(args?.method || 'GET').trim().toUpperCase();
  return readJobStatus(descriptor.id, method, String(args?.path || '').trim(), args?.wait_ms, (signal, observed) =>
    executeSingleRequest(descriptor, rawKey, args, transport, signal, observed), cancellation);
}

async function executeSingleRequest(
  descriptor: ApiPluginDescriptor, rawKey: string, args: Record<string, unknown> | undefined,
  transport: ApiPluginTransport, signal?: AbortSignal, observed?: (value: unknown) => void,
): Promise<PrometheusToolExecutionResult> {
  const spec = descriptor.api;
  if (!spec) return fail(`${displayName(descriptor)} has no api block.`);
  const name = displayName(descriptor);
  const requested = typeof args?.path === 'string' ? args.path.trim() : '';
  const pathError = validateConnectorApiPath(requested);
  if (pathError) return fail(`${pathError} Example: ${spec.check}`);
  const merged = withQuery(requested, args?.query);
  if (merged.error) return fail(merged.error);
  const path = merged.path!;
  if (validateConnectorApiPath(path)) return fail(`${validateConnectorApiPath(path)}`);
  const method = String(args?.method || 'GET').trim().toUpperCase();
  if (!(API_REQUEST_METHODS as readonly string[]).includes(method)) return fail(`method must be one of ${API_REQUEST_METHODS.join(', ')}.`);
  const bases = apiPluginBases(spec);
  const baseName = String(args?.api || DEFAULT_API_BASE).trim() || DEFAULT_API_BASE;
  if (!bases[baseName]) return fail(`api must be one of ${Object.keys(bases).join(', ')}.`);
  const denied = deniedApiRule(spec, method, path);
  if (denied) return fail(`${name} blocks ${method} ${path.split('?')[0]} (plugin rule "${denied}"). Use the service's own site for this, or ask the owner to change the plugin.`);

  // This JSON transport waits for EOF. A fal queue SSE status feed can stay
  // open indefinitely. Read one snapshot of the same job instead; re-enter
  // validation (including both deny rules) and never replay a submission.
  const pathname = path.split('?')[0];
  if (descriptor.id === 'fal' && method === 'GET' && bases[baseName] === 'https://queue.fal.run'
      && pathname.endsWith('/status/stream')) {
    const snapshot = pathname.slice(0, -'/stream'.length);
    if (jobStatusPath('fal', method, snapshot)) {
      return executeSingleRequest(descriptor, rawKey, { ...args, path: snapshot + path.slice(pathname.length), query: undefined }, transport, signal, observed);
    }
  }

  const hasBody = args?.body !== undefined && args?.body !== null && method !== 'GET' && method !== 'HEAD';
  let payload: string | undefined;
  if (hasBody) {
    try { payload = spec.body === 'form' ? encodeFormBody(args!.body) : JSON.stringify(args!.body); } catch { return fail('body must be JSON-serializable.'); }
    if (payload === undefined) return fail('body must be a JSON value.');
    if (payload.length > MAX_BODY_CHARS) return fail(`body must be ${MAX_BODY_CHARS} characters or fewer.`);
  }

  const key = normalizeApiKey(rawKey, spec.auth.style);
  if (!key) return fail(`${name} has no usable API key. Ask the owner to save it again in Connections.`);
  const url = `${bases[baseName]}${path}`;
  try {
    assertCurrentPluginPermission({ kind: 'network', url });
  } catch {
    return fail(`${name} is not allowed to reach ${new URL(url).hostname}.`);
  }
  try {
    assertCurrentPluginPermission({ kind: 'sideEffect', level: method === 'GET' || method === 'HEAD' ? 'read' : 'external' });
  } catch {
    return fail(`${name} is set up as read-only, so only GET and HEAD requests are allowed.`);
  }

  const [authName, authValue] = apiAuthHeader(spec.auth, key);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(spec.headers || {}),
    [authName]: authValue,
    ...(hasBody ? { 'Content-Type': spec.body === 'form' ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
  };
  const label = `${name} API ${method} ${Object.keys(bases).length > 1 ? `[${baseName}] ` : ''}${path}`;
  let res: Response;
  try {
    res = await send(url, { method, headers, body: hasBody ? payload : undefined, signal }, transport);
  } catch (err: any) {
    if (err instanceof OutboundUrlBlockedError) return fail(`${label} blocked: ${err.message}`);
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return fail(`${label} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`);
    return fail(`${label} failed: ${scrub(String(err?.message || err), key).slice(0, 300)}`);
  }
  if (res.status >= 300 && res.status < 400) {
    await discard(res);
    let target = 'another URL';
    try { target = new URL(res.headers.get('location') || '', url).host || target; } catch { /* keep generic */ }
    return fail(`${label} -> ${res.status} (redirect to ${target} not followed; the key only goes to ${apiPluginHosts(spec).join(', ')})`);
  }
  const { text, truncated } = method === 'HEAD' ? { text: '', truncated: false } : await readBounded(res);
  let out = scrub(text, key);
  // Re-scrub after decoding: JSON escapes (\u002d) would otherwise turn back into the literal key.
  if (out && !truncated) { try { const parsed = JSON.parse(out); observed?.(parsed?.status); out = scrub(JSON.stringify(parsed, null, 2), key); } catch { /* keep raw text */ } }
  if (out.length > MAX_RESULT_CHARS) out = `${out.slice(0, MAX_RESULT_CHARS)}\n...[truncated ${out.length - MAX_RESULT_CHARS} chars]`;
  else if (truncated) out = `${out}\n...[response over ${MAX_RESPONSE_BYTES} bytes truncated]`;
  const head = `${label} -> ${res.status}`;
  return res.ok ? ok(out ? `${head}\n${out}` : head) : fail(out ? `${head}\n${out}` : head);
}

export interface ApiKeyCheck { ok: boolean; message: string; details: Record<string, unknown> }

/**
 * Prove a key works: GET the plugin's check path WITHOUT the key (must not
 * succeed, so a public endpoint cannot fake "connected"), then WITH it (must
 * return 2xx). Fixed messages only: provider bodies are never stored.
 */
export async function checkApiPluginKey(
  descriptor: ApiPluginDescriptor,
  rawKey: string,
  transport: ApiPluginTransport = defaultTransport,
): Promise<ApiKeyCheck> {
  const spec = descriptor.api;
  const name = displayName(descriptor);
  if (!spec) return { ok: false, message: `${name} has no api block to check.`, details: { reason: 'no_api' } };
  const key = normalizeApiKey(rawKey, spec.auth.style);
  if (!key) return { ok: false, message: `No usable ${name} API key was saved.`, details: { reason: 'missing_key' } };
  const url = `${spec.baseUrl}${spec.check}`;
  const host = new URL(url).hostname;
  try { assertPluginPermission(descriptor, { kind: 'network', url }); } catch {
    return { ok: false, message: `${name} is not allowed to reach ${host}.`, details: { reason: 'permission' } };
  }
  const baseHeaders: Record<string, string> = { Accept: 'application/json', ...(spec.headers || {}) };
  let anonymous: number;
  try {
    const res = await send(url, { method: 'GET', headers: baseHeaders }, transport);
    anonymous = res.status;
    await discard(res);
  } catch {
    return { ok: false, message: `Could not reach ${host} to check the key. Try verifying again.`, details: { reason: 'unreachable' } };
  }
  if (anonymous >= 200 && anonymous < 300) {
    return {
      ok: false,
      message: `${name}'s check path ${spec.check} answers without a key, so it can't prove the key works. The plugin needs a check path that requires the key.`,
      details: { reason: 'check_path_public', anonymousStatus: anonymous },
    };
  }
  if (anonymous === 429 || anonymous >= 500 || anonymous < 400) {
    return { ok: false, message: `${host} returned HTTP ${anonymous} before the key could be checked. Try verifying again.`, details: { reason: 'inconclusive', anonymousStatus: anonymous } };
  }
  const [authName, authValue] = apiAuthHeader(spec.auth, key);
  let keyed: number;
  try {
    const res = await send(url, { method: 'GET', headers: { ...baseHeaders, [authName]: authValue } }, transport);
    keyed = res.status;
    await discard(res);
  } catch {
    return { ok: false, message: `Could not reach ${host} to check the key. Try verifying again.`, details: { reason: 'unreachable', anonymousStatus: anonymous } };
  }
  if (keyed >= 200 && keyed < 300) {
    return { ok: true, message: `${name} accepted the key (GET ${spec.check}: ${keyed} with the key, ${anonymous} without).`, details: { anonymousStatus: anonymous, keyedStatus: keyed } };
  }
  if (keyed === 401 || keyed === 403) {
    return { ok: false, message: `${name} rejected the key (HTTP ${keyed}). Check it's the right key with access to ${spec.check}, then save it again.`, details: { reason: 'rejected', anonymousStatus: anonymous, keyedStatus: keyed } };
  }
  return { ok: false, message: `${name}'s key check returned HTTP ${keyed}.`, details: { reason: 'unexpected_status', anonymousStatus: anonymous, keyedStatus: keyed } };
}

/** Why a bound key may not be used right now, or null when it may. */
export function apiPluginPinProblem(descriptor: ApiPluginDescriptor, configDir = getConfig().getConfigDir()): string | null {
  const spec = descriptor.api!;
  const name = displayName(descriptor);
  const bound = boundPluginCredentialPin(configDir, descriptor.id);
  if (!bound.bound) return `${name} has no key saved through Connections. Connect it with connection_ops(action:"connect", service:"${descriptor.id}") so the owner can save the key on the secure card.`;
  if (bound.pin !== apiPluginPin(spec)) {
    return `${name}'s API hosts or sign-in style changed after the key was saved, so the key stays locked to the old settings. Ask the owner to save the key again in Connections to approve ${apiPluginHosts(spec).join(', ')}.`;
  }
  return null;
}

function apiPluginToolDefinition(descriptor: LoadedExtensionDescriptor): PrometheusExtensionTool {
  const spec = descriptor.api!;
  const name = displayName(descriptor);
  const bases = Object.keys(apiPluginBases(spec));
  const hosts = apiPluginHosts(spec).join(', ');
  const properties: Record<string, unknown> = {
    path: { type: 'string', description: `Path relative to ${spec.baseUrl}, query string allowed, e.g. ${spec.check}` },
    method: { type: 'string', enum: [...API_REQUEST_METHODS], description: 'HTTP method, default GET' },
    query: { type: 'object', description: 'Optional query parameters as name: value pairs' },
    body: { type: 'object', description: `Optional ${spec.body === 'form' ? 'form-encoded' : 'JSON'} body for write methods` },
  };
  if (descriptor.id === 'fal') properties.wait_ms = jobWaitParameter;
  if (bases.length > 1) properties.api = { type: 'string', enum: bases, description: `Which ${name} host to call (default ${DEFAULT_API_BASE})` };
  return {
    name: apiPluginToolName(descriptor.id),
    connectorId: descriptor.id,
    description: `[${name}] Call any ${name} API endpoint. The saved key is added server-side and only sent to ${hosts}. GET/HEAD are reads; POST/PUT/PATCH ask for approval; DELETE is destructive.${spec.docs ? ` API docs: ${spec.docs}` : ''}`,
    parameters: { type: 'object', required: ['path'], properties },
    execute: async (args, context) => {
      const problem = apiPluginPinProblem(descriptor);
      if (problem) return fail(problem);
      const key = context.getCredential(spec.auth.field);
      if (!key) return fail(`${name} is not connected. Connect it in Connections, then try again.`);
      return executeApiPluginRequest(descriptor, key, args, defaultTransport, context.signal);
    },
  };
}

function apiPluginKeyBound(id: string): boolean {
  try {
    const configDir = getConfig().getConfigDir();
    return boundPluginCredentialPin(configDir, id).bound && !pluginCredentialState(configDir, id).stopped;
  } catch {
    return false;
  }
}

/**
 * Give every connector manifest with an `api` block its request tool and a
 * connector runtime record. A plugin whose own index.js already registered the
 * tool keeps its hand-written version.
 */
export function registerApiPluginTools(registry: ApiPluginRegistry, descriptors: LoadedExtensionDescriptor[]): number {
  let registered = 0;
  for (const descriptor of descriptors) {
    if (descriptor.kind !== 'connector' || !descriptor.api) continue;
    const toolName = apiPluginToolName(descriptor.id);
    try {
      if (!registry.getTool(toolName)) {
        registry.registerTool(descriptor.id, apiPluginToolDefinition(descriptor));
        registered += 1;
      }
      if (!registry.getConnector(descriptor.id)) {
        const name = displayName(descriptor);
        registry.registerConnector(descriptor.id, {
          id: descriptor.id,
          name,
          authType: 'api_key',
          toolNames: [toolName],
          isConnected: () => apiPluginKeyBound(descriptor.id),
          hasCredentials: () => apiPluginKeyBound(descriptor.id),
          describeStatus: () => (apiPluginKeyBound(descriptor.id)
            ? `API plugin for ${apiPluginHosts(descriptor.api!).join(', ')}; use api_request(connector:"${descriptor.id}")`
            : 'API plugin installed; key not saved'),
        });
      }
    } catch (err: any) {
      console.warn(`[extensions] API plugin ${descriptor.id} could not register: ${String(err?.message || err)}`);
    }
  }
  return registered;
}
