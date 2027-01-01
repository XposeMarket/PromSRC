/**
 * `api_request(connector, method, path, query?, body?)`: one tool for the raw
 * API of every connected service. It resolves to that connector's own request
 * tool (`connector_<id>_api_request`, or `x_api_request` for X) BEFORE policy
 * and approval run, so availability, per-method approval, account selection and
 * the key's host pin all apply to the real tool exactly as if it were called
 * directly. Nothing here sees a credential.
 */
import { jobWaitParameter } from './remote-job-wait.js';
import { ensurePrometheusExtensionRuntimeLoaded } from '../extension-bootstrap.js';
import { CONNECTOR_ACCOUNT_PROPERTY, getExtensionRuntimeRegistry } from '../runtime-registry.js';
import { API_REQUEST_METHODS, validateConnectorApiPath } from './api-spec.js';
import { withQuery } from './api-plugin-runtime.js';

export const GENERIC_API_REQUEST_TOOL = 'api_request';

const API_TOOL = /^connector_([a-z0-9]+)_api_request$/;

export const GENERIC_API_REQUEST_TOOL_DEF = {
  type: 'function',
  function: {
    name: GENERIC_API_REQUEST_TOOL,
    description:
      'Call any REST endpoint of a connected service through its saved connection. connector = the id from connector_list (e.g. github, shopmonkey, or an API plugin like fal). ' +
      'The key is added server-side and only sent to that service\'s approved hosts. GET/HEAD are reads; POST/PUT/PATCH ask for approval; DELETE is destructive. ' +
      'Check the service\'s <id>-api skill or official API docs for endpoints. Service not connected yet: connection_ops discover; if it returns research_required and the service uses an API key, read its official API docs and create it with plugin_ops(action:"create_api").',
    parameters: {
      type: 'object',
      required: ['connector', 'path'],
      properties: {
        connector: { type: 'string', description: 'Connector id, e.g. fal, github, shopmonkey (see connector_list).' },
        method: { type: 'string', enum: [...API_REQUEST_METHODS], description: 'HTTP method, default GET.' },
        path: { type: 'string', description: 'Path relative to the service API base, starting with /, e.g. /v1/models. Query string allowed.' },
        query: { type: 'object', description: 'Optional query parameters as name: value pairs.' },
        body: { type: 'object', description: 'Optional JSON body for write methods.' },
        api: { type: 'string', description: 'Optional named base URL when the service has several hosts.' },
        wait_ms: jobWaitParameter,
        account: CONNECTOR_ACCOUNT_PROPERTY,
      },
    },
  },
} as const;

/** Request tool name for a connector id. */
export function apiRequestToolFor(connectorId: string): string {
  return connectorId === 'x' ? 'x_api_request' : `connector_${connectorId}_api_request`;
}

type Registry = ReturnType<typeof getExtensionRuntimeRegistry>;

/** Connector ids whose request tool is registered and currently usable. */
export function listApiRequestConnectors(registry: Registry = getExtensionRuntimeRegistry()): string[] {
  const ids: string[] = [];
  for (const tool of registry.listTools()) {
    const id = tool.name === 'x_api_request' ? 'x' : API_TOOL.exec(tool.name)?.[1];
    if (id && registry.isToolAvailable(tool.name)) ids.push(id);
  }
  return [...new Set(ids)].sort();
}

const SETUP_HINT = 'To add a service that is not installed: connection_ops(action:"discover"); if it returns research_required and the service uses an API key, read its official API docs and create it with plugin_ops(action:"create_api"), then connection_ops connect so the owner can save the key.';

/**
 * Rewrite an `api_request` call to the connector's own request tool. Returns
 * null for any other tool name. `query` is folded into `path` so connectors
 * whose tool only takes a path still receive it.
 */
export function resolveGenericApiRequestCall(name: string, rawArgs: unknown): { name: string; args: Record<string, unknown>; error?: string } | null {
  if (name !== GENERIC_API_REQUEST_TOOL) return null;
  const args: Record<string, unknown> = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : {};
  const connector = String(args.connector ?? args.connector_id ?? '').trim().toLowerCase();
  delete args.connector;
  delete args.connector_id;
  ensurePrometheusExtensionRuntimeLoaded();
  const registry = getExtensionRuntimeRegistry();
  const available = () => listApiRequestConnectors(registry).join(', ') || 'none';
  if (!connector) return { name, args, error: `api_request needs connector. Connected API connectors: ${available()}.` };
  if (!/^[a-z0-9_]+$/.test(connector)) return { name, args, error: `connector must be a connector id such as github or fal. Connected API connectors: ${available()}.` };
  const target = apiRequestToolFor(connector);
  if (!registry.getTool(target)) {
    return { name, args, error: `"${connector}" has no API request tool. Connected API connectors: ${available()}. ${SETUP_HINT}` };
  }
  if (args.query !== undefined && args.query !== null) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    const pathError = validateConnectorApiPath(path);
    if (pathError) return { name, args, error: pathError };
    const merged = withQuery(path, args.query);
    if (merged.error) return { name, args, error: merged.error };
    args.path = merged.path;
    delete args.query;
  }
  // The fal and GitHub tools check the value themselves; other connectors would silently ignore it.
  if (args.wait_ms !== undefined && ((connector !== 'fal' && connector !== 'github') || String(args.method || 'GET').trim().toUpperCase() !== 'GET')) {
    return { name, args, error: 'wait_ms only works on a fal or GitHub GET. Nothing was requested; repeat this call without it.' };
  }
  return { name: target, args };
}
