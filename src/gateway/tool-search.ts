/**
 * Tool Search bridge (modelled on Hermes tools/tool_search.py and OpenClaw
 * tool_search_code). Connector, MCP and composite tools are not sent to the
 * model up front; three small core tools let it find, inspect, and call them:
 *
 *   tool_search({query})          -> ranked names + one-line summaries
 *   tool_describe({name})         -> full JSON schema for one tool
 *   tool_call({name, arguments})  -> run it (through normal executeTool, so
 *                                    approval/policy gates still apply)
 *
 * tool_call only accepts names that are currently in the searchable catalog
 * (connected connectors, available MCP tools, saved composites, and native
 * category tools that are not loaded). It cannot reach disconnected connectors,
 * source-edit tools, or anything outside the calling run's tool ceiling, and a
 * native call loads its category so the schema is present on later rounds.
 */
import { ensurePrometheusExtensionRuntimeLoaded } from '../extensions/extension-bootstrap';
import { getExtensionRuntimeRegistry } from '../extensions/runtime-registry';
import { GENERIC_API_REQUEST_TOOL_DEF, listApiRequestConnectors } from '../extensions/api-plugin/generic-api-request';
import { getMCPManager } from './mcp-manager';

/** Common agent spellings for required args (GitHub REST names, camelCase). */
const REQUIRED_ARG_ALIASES: Record<string, string[]> = {
  pr_number: ['pull_number', 'prNumber', 'pullNumber', 'number'],
  issue_number: ['issueNumber', 'number'],
  file_id: ['fileId', 'id'],
  message_id: ['messageId', 'id'],
  thread_id: ['threadId'],
};

function toCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

function isBlankArg(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * Fill a missing required key from a known alias or its camelCase spelling so the
 * tool_call bridge matches the direct tool path (which already accepts aliases).
 * The alias key is kept as well; connector runtimes ignore unknown keys.
 */
export function applyRequiredArgAliases(required: string[], callArgs: any): any {
  if (!callArgs || typeof callArgs !== 'object' || Array.isArray(callArgs)) return callArgs;
  let out = callArgs;
  for (const key of required) {
    if (!isBlankArg(out[key])) continue;
    const candidates = [...(REQUIRED_ARG_ALIASES[key] || []), toCamel(key)];
    const hit = candidates.find((alias) => alias !== key && !isBlankArg(out[alias]));
    if (hit) {
      if (out === callArgs) out = { ...callArgs };
      out[key] = out[hit];
    }
  }
  return out;
}

/**
 * Read the target tool's arguments from a tool_call request. `arguments` is the
 * documented key; models also send `parameters`/`params` (the function-schema
 * word) or `args`/`input`, or put the arguments next to `name`. Dropping those
 * silently turned a correct call into a misleading "missing required argument"
 * error (tool_audit 2026-12-06 06:05, connector_github_api_request x2).
 */
export function resolveToolCallArgs(args: any): any {
  if (!args || typeof args !== 'object') return {};
  for (const key of ['arguments', 'args', 'input', 'parameters', 'params']) {
    if (args[key] !== undefined && args[key] !== null) return args[key];
  }
  const flat: Record<string, any> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'name' && key !== 'tool') flat[key] = value;
  }
  return flat;
}

export const TOOL_SEARCH_TOOL_NAMES = new Set(['tool_search', 'tool_describe', 'tool_call']);

export interface ToolCatalogEntry {
  name: string;
  source: 'connector' | 'connector_wrapper' | 'mcp' | 'composite' | 'native';
  group: string;
  description: string;
  parameters: any;
  /** Native entries: the tool category that owns the schema. */
  category?: string;
}

/**
 * Native Prometheus tools that live in on-demand categories (browser, desktop,
 * media, automations, model management, ...). Built from the real tool
 * builder so names, descriptions and schemas never drift from what a loaded
 * category would show. Source-edit and dynamic connector/MCP categories are
 * excluded (see NEVER_AUTO_LOAD_TOOL_CATEGORIES).
 */
function listNativeCategoryTools(): ToolCatalogEntry[] {
  const { buildTools, getToolCategory, hideDuplicateWorkspaceSchemas } = require('./tool-builder') as typeof import('./tool-builder');
  const { getRuntimeToolCategoryIds } = require('../runtime/tool-category-manifest') as typeof import('../runtime/tool-category-manifest');
  const { canAutoLoadToolCategory } = require('../runtime/tool-category-strong-intent') as typeof import('../runtime/tool-category-strong-intent');
  const categories = new Set<string>(getRuntimeToolCategoryIds().map(String).filter((category) => canAutoLoadToolCategory(category)));
  const defs = buildTools({ getMCPManager, skipDynamicExtensionTools: true }, categories) as any[];
  const out: ToolCatalogEntry[] = [];
  for (const def of hideDuplicateWorkspaceSchemas(defs, categories)) {
    const fn = def?.function || def;
    const name = String(fn?.name || '');
    const category = name ? getToolCategory(name) : null;
    if (!name || !category || !canAutoLoadToolCategory(String(category))) continue;
    out.push({
      name,
      source: 'native',
      group: String(category),
      category: String(category),
      description: String(fn?.description || ''),
      parameters: fn?.parameters || { type: 'object', properties: {} },
    });
  }
  return out;
}

const CATALOG_TTL_MS = 5_000;
let externalCache: { at: number; entries: ToolCatalogEntry[] } | null = null;
let catalogCache: { at: number; entries: ToolCatalogEntry[] } | null = null;

function argSummary(parameters: any): string {
  const props = Object.keys(parameters?.properties || {});
  const required = new Set<string>(Array.isArray(parameters?.required) ? parameters.required : []);
  return props.slice(0, 10).map(key => {
    const prop = parameters.properties[key];
    const item = prop?.items?.type;
    const array = prop?.type === 'array' ? `:${['string', 'integer', 'number', 'boolean', 'object'].includes(item) ? item : 'unknown'}[]` : '';
    return `${key}${required.has(key) ? '' : '?'}${array}`;
  }).join(', ')
    + (props.length > 10 ? ', ...' : '');
}

function oneLine(text: string, max = 140): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

export function buildToolCatalog(options: { force?: boolean } = {}): ToolCatalogEntry[] {
  return collectCatalog(options.force, false);
}

function collectCatalog(force: boolean | undefined, externalOnly: boolean): ToolCatalogEntry[] {
  const now = Date.now();
  if (!force && catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.entries;
  if (externalOnly && externalCache && now - externalCache.at < CATALOG_TTL_MS) return externalCache.entries;
  const entries: ToolCatalogEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: ToolCatalogEntry) => {
    if (!entry.name || seen.has(entry.name)) return;
    seen.add(entry.name);
    entries.push(entry);
  };

  try {
    ensurePrometheusExtensionRuntimeLoaded();
    const registry = getExtensionRuntimeRegistry();
    const apiConnectors = listApiRequestConnectors(registry);
    if (apiConnectors.length) {
      const fn = GENERIC_API_REQUEST_TOOL_DEF.function;
      push({ name: fn.name, source: 'connector', group: 'api', description: `${fn.description} Connected: ${apiConnectors.join(', ')}.`, parameters: fn.parameters });
    }
    for (const def of registry.listConnectedConnectorToolDefinitions()) {
      const fn = def?.function || def;
      const name = String(fn?.name || '');
      if (!name) continue;
      push({
        name,
        source: 'connector',
        group: registry.getConnectorIdForTool(name) || 'connector',
        description: String(fn?.description || ''),
        parameters: fn?.parameters || { type: 'object', properties: {} },
      });
    }
  } catch { /* extension runtime optional */ }

  try {
    const { isManagedMcpToolAvailable } = require('../connections/runtime');
    for (const tool of getMCPManager().getAllTools()) {
      try { if (!isManagedMcpToolAvailable(tool.serverId, tool.name)) continue; } catch { /* legacy exposure */ }
      push({
        name: `mcp__${tool.serverId}__${tool.name}`,
        source: 'mcp',
        group: `mcp:${tool.serverId}`,
        description: `[MCP:${tool.serverName}] ${tool.description || ''}`,
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      });
    }
  } catch { /* MCP not ready */ }

  try {
    const { getCompositeDefs } = require('./tools/composite-tools');
    for (const def of getCompositeDefs()) {
      const fn = def?.function || def;
      push({
        name: String(fn?.name || ''),
        source: 'composite',
        group: 'composite',
        description: String(fn?.description || ''),
        parameters: fn?.parameters || { type: 'object', properties: {} },
      });
    }
  } catch { /* composites dir may not exist */ }

  // Native tools are appended last and never displace an external entry.
  // A prompt summary must never seed the full search or dispatch cache.
  if (externalOnly) {
    externalCache = { at: now, entries };
    return entries;
  }
  try {
    for (const entry of listNativeCategoryTools()) push(entry);
  } catch { /* tool builder unavailable in isolated callers */ }

  externalCache = null;
  catalogCache = { at: now, entries };
  return entries;
}

export function invalidateToolCatalog(): void {
  externalCache = null;
  catalogCache = null;
}

function tokenize(text: string): string[] {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 1);
}

/** Simple BM25-lite scoring over name (x3), group (x2) and description. */
export function searchToolCatalog(query: string, limit = 8, catalog = buildToolCatalog()): Array<ToolCatalogEntry & { score: number }> {
  const terms = tokenize(query);
  if (!terms.length) return catalog.slice(0, limit).map((entry) => ({ ...entry, score: 0 }));
  const scored = catalog.map((entry) => {
    const nameTokens = tokenize(entry.name);
    const groupTokens = tokenize(entry.group);
    const descTokens = tokenize(entry.description);
    let score = 0;
    for (const term of terms) {
      if (entry.name.toLowerCase() === term) score += 10;
      if (nameTokens.includes(term)) score += 3;
      else if (nameTokens.some((token) => token.startsWith(term) || term.startsWith(token))) score += 1.5;
      if (groupTokens.includes(term)) score += 2;
      const hits = descTokens.filter((token) => token === term || token.startsWith(term)).length;
      if (hits) score += 1 + Math.log(hits);
    }
    return { ...entry, score };
  });
  return scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, Math.min(25, limit)));
}

/** Short prompt/status line: which groups are searchable right now. */
export function summarizeToolCatalog(catalog = collectCatalog(false, true)): string {
  // Native category tools are already described by the [TOOLS] category menu.
  const external = catalog.filter((entry) => entry.source !== 'native');
  if (!external.length) return '';
  const groups = new Map<string, number>();
  for (const entry of external) groups.set(entry.group, (groups.get(entry.group) || 0) + 1);
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, count]) => `${group}(${count})`)
    .join(', ');
}

export function getToolSearchDefinitions(): any[] {
  return [
    {
      type: 'function',
      function: {
        name: 'tool_search',
        description:
          'Search tools that are not loaded in your tool list: Prometheus tool categories (browser, desktop, media, automations, agents, model switching, ...) and connected apps, MCP servers and saved composites (GitHub, Gmail, Notion, Slack, ...). '
          + 'Returns tool names, argument lists (? = optional) and one-line summaries. Then call tool_call directly; use tool_describe only when you need the full schema.',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string', description: 'What you want to do, e.g. "list github pull requests" or "read gmail thread".' },
            limit: { type: 'number', description: 'Max results. Default 8, max 25.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'tool_describe',
        description: 'Return the full JSON schema and description for one tool found with tool_search.',
        parameters: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', description: 'Exact tool name from tool_search.' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'tool_call',
        description:
          'Call a connected-app, MCP or composite tool found with tool_search. For a Prometheus category tool, tool_call loads its category instead, and you then call that tool directly. Normal approval gates apply (sends, merges, posts, purchases still ask). '
          + 'Only tools returned by tool_search are callable here.',
        parameters: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', description: 'Exact tool name from tool_search.' },
            arguments: { type: 'object', description: 'Arguments for that tool.' },
          },
        },
      },
    },
  ];
}

export type ToolSearchExecute = (name: string, args: any) => Promise<{ name: string; args: any; result: string; error: boolean; [key: string]: any }>;

export interface ToolSearchContext {
  /** Tool allowlist of the calling run (handleChat records it); undefined = unrestricted. */
  toolCeiling?: string[];
  /** Load a native tool's category for the calling session. */
  activateCategory?: (category: string) => void;
}

function withinToolCeiling(name: string, ceiling: string[] | undefined): boolean {
  if (!ceiling || ceiling.length === 0) return true;
  return ceiling.some((pattern) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
}

export async function handleToolSearchTool(
  name: string,
  args: any,
  execute: ToolSearchExecute,
  context: ToolSearchContext = {},
): Promise<{ name: string; args: any; result: string; error: boolean; [key: string]: any } | null> {
  if (!TOOL_SEARCH_TOOL_NAMES.has(name)) return null;
  // A restricted run only discovers and calls what its allowlist permits.
  const catalog = buildToolCatalog().filter((entry) => entry.source !== 'native' || withinToolCeiling(entry.name, context.toolCeiling));

  if (name === 'tool_search') {
    const query = String(args?.query || args?.q || '').trim();
    const limit = Math.floor(Number(args?.limit) || 8);
    if (!catalog.length) {
      return { name, args, result: 'No connected-app, MCP or composite tools are available. Use connector_list to see what is connected, or connection_ops (integration_admin) to connect one.', error: false };
    }
    const hits = searchToolCatalog(query, limit, catalog);
    if (!hits.length) {
      return { name, args, result: `No tools matched "${query}". Searchable groups: ${summarizeToolCatalog(catalog)}.`, error: false };
    }
    const lines = hits.map((hit) => `- ${hit.name}(${argSummary(hit.parameters)}) [${hit.source === 'native' ? `category ${hit.group}` : hit.group}]: ${oneLine(hit.description)}`);
    const nativeNote = hits.some((hit) => hit.source === 'native')
      ? ' For a category tool, tool_call (or a direct call) loads its category; then call it directly.'
      : '';
    return {
      name,
      args,
      result: `${hits.length} match(es) for "${query}":\n${lines.join('\n')}\nCall with tool_call({"name":"<tool>","arguments":{...}}).${nativeNote}`,
      error: false,
    };
  }

  const target = String(args?.name || args?.tool || '').trim();
  const entry = catalog.find((item) => item.name === target);
  if (!entry) {
    const suggestions = target ? searchToolCatalog(target.replace(/_/g, ' '), 5, catalog).map((hit) => hit.name) : [];
    return {
      name,
      args,
      result: `"${target || '(missing name)'}" is not in the searchable tool catalog.${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''} Use tool_search first.`,
      error: true,
    };
  }

  if (name === 'tool_describe') {
    return {
      name,
      args,
      result: JSON.stringify({ name: entry.name, group: entry.group, source: entry.source, description: entry.description, parameters: entry.parameters }, null, 2).slice(0, 12_000),
      error: false,
    };
  }

  let callArgs = resolveToolCallArgs(args);
  if (typeof callArgs === 'string') {
    try { callArgs = JSON.parse(callArgs); } catch { return { name, args, result: 'tool_call arguments must be an object (or a JSON object string).', error: true }; }
  }
  const required: string[] = Array.isArray(entry.parameters?.required) ? entry.parameters.required : [];
  callArgs = applyRequiredArgAliases(required, callArgs);
  const missing = required.filter((key) => callArgs?.[key] === undefined || callArgs?.[key] === null || callArgs?.[key] === '');
  if (missing.length) {
    return { name, args, result: `${entry.name} is missing required argument(s): ${missing.join(', ')}. Arguments: ${argSummary(entry.parameters)}. Pass them as tool_call({"name":"${entry.name}","arguments":{...}}).`, error: true };
  }
  if (entry.source === 'connector') {
    const invalid = Object.keys(entry.parameters?.properties || {}).find(key => entry.parameters.properties[key]?.type === 'array'
      && callArgs?.[key] !== undefined && !Array.isArray(callArgs[key]));
    if (invalid) return { name, args, result: `${entry.name}: ${invalid} must be a JSON array, even for a single item. Arguments: ${argSummary(entry.parameters)}.`, error: true };
  }
  if (entry.source === 'native') {
    // Native tools are loaded, not proxied: the model then calls the tool by its
    // own name, so trust labeling, observation, approval binding and voice/agent
    // policies all see the real call (Astra review, perf/tool-activation).
    if (!entry.category || !context.activateCategory) {
      return { name, args, result: `${entry.name} belongs to a Prometheus tool category. Call request_tool_category({"category":"${entry.group}"}) and then call ${entry.name} directly.`, error: true };
    }
    try {
      context.activateCategory(entry.category);
    } catch (err: any) {
      return { name, args, result: `Could not load the "${entry.category}" tools: ${err?.message || err}`, error: true };
    }
    return {
      name,
      args,
      result: `Loaded the "${entry.category}" tools. If ${entry.name} is offered on the next turn, call it directly with these arguments (not executed; filtered clients may omit it): ${JSON.stringify(callArgs || {}).slice(0, 600)}`,
      error: false,
    };
  }
  const result = await execute(entry.name, callArgs || {});
  return { ...result, name: entry.name };
}
