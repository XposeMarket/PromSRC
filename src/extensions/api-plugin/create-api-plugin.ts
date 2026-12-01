/**
 * plugin_ops create_api / uninstall for manifest-only API plugins.
 *
 * The caller (usually Prom, after reading the service's official API docs)
 * supplies only service facts: id, name, base URL, auth style and a check path.
 * The server derives everything that matters for safety (permissions, the
 * secure-card key field, tool names, runtime binding), so a model can never
 * pick tool names, extra hosts or credential fields. Installing hot-reloads the
 * plugin; the owner then saves the key once on the secure card, which names
 * the only hosts it will be sent to.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../../config/config.js';
import { ConnectionStore } from '../../connections/connection-store.js';
import { installUserPlugin, removeUserPlugin } from '../install-service.js';
import { EXTENSION_DESCRIPTOR_FILENAME, loadBundledExtensionDescriptors, resolveUserPluginsDir } from '../loader.js';
import { getExtensionDescriptor } from '../registry.js';
import { parseExtensionDescriptor } from '../schema.js';
import type { SkillInstaller } from '../plugin-import/import-service.js';
import {
  API_AUTH_STYLES, API_PLUGIN_BINDING, API_PLUGIN_ID, ApiPluginSpecSchema, apiPluginHosts, apiPluginToolName, type ApiPluginSpec,
} from './api-spec.js';

const SIDECAR = 'api-plugin.json';
const KEY_FIELD = 'apiKey';
const MAX_SKILL_CHARS = 20_000;

export interface CreateApiPluginInput {
  id?: unknown; name?: unknown; description?: unknown;
  docs_url?: unknown; key_url?: unknown; key_help?: unknown;
  base_url?: unknown; auth?: unknown; auth_header?: unknown; check_path?: unknown;
  extra_bases?: unknown; headers?: unknown; deny?: unknown; read_only?: unknown; body?: unknown;
}

type Sidecar = { version: 1; skill?: string };

function pick(input: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) if (input[key] !== undefined && input[key] !== null && input[key] !== '') return input[key];
  return undefined;
}

function text(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function httpsUrl(value: unknown, label: string): string | undefined {
  const raw = text(value, 500);
  if (!raw) return undefined;
  try { if (new URL(raw).protocol === 'https:') return raw; } catch { /* fall through */ }
  throw new Error(`${label} must be an https URL.`);
}

function zodMessage(error: { issues: Array<{ path: Array<string | number>; message: string }> }): string {
  return error.issues.map((issue) => `${issue.path.join('.') || 'api'}: ${issue.message}`).join('; ');
}

/** Build the full manifest from service facts. Throws a precise, model-fixable error. */
export function buildApiPluginManifest(rawInput: CreateApiPluginInput | Record<string, unknown>): Record<string, unknown> {
  const input = (rawInput || {}) as Record<string, unknown>;
  const id = text(pick(input, 'id'), 40).toLowerCase();
  if (!API_PLUGIN_ID.test(id)) throw new Error('id must be 2-32 lowercase letters/digits starting with a letter, e.g. "fal" or "deepgram".');
  const name = text(pick(input, 'name'), 60) || id;
  const description = text(pick(input, 'description'), 300);
  if (!description) throw new Error('description is required: one line on what the service does.');
  const docs = httpsUrl(pick(input, 'docs_url', 'docsUrl', 'docs'), 'docs_url');
  if (!docs) throw new Error('docs_url is required: the official API reference you read.');
  const keyUrl = httpsUrl(pick(input, 'key_url', 'keyUrl'), 'key_url');
  const style = text(pick(input, 'auth', 'auth_style', 'authStyle'), 20).toLowerCase();
  if (!(API_AUTH_STYLES as readonly string[]).includes(style)) {
    throw new Error(`auth must be one of ${API_AUTH_STYLES.join(', ')}: bearer = "Authorization: Bearer <key>", key = "Authorization: Key <key>", token = "Authorization: Token <key>", header = the raw key in auth_header (e.g. X-API-Key).`);
  }
  const header = text(pick(input, 'auth_header', 'authHeader'), 64);
  const readOnly = pick(input, 'read_only', 'readOnly') === true;
  const candidate: Record<string, unknown> = {
    baseUrl: text(pick(input, 'base_url', 'baseUrl'), 300).replace(/\/+$/, ''),
    auth: { style, field: KEY_FIELD, ...(style === 'header' ? { header } : {}) },
    check: text(pick(input, 'check_path', 'checkPath', 'check'), 500),
    docs,
  };
  const bases = pick(input, 'extra_bases', 'extraBases', 'bases');
  if (bases) candidate.bases = bases;
  const headers = pick(input, 'headers');
  if (headers) candidate.headers = headers;
  const deny = pick(input, 'deny', 'deny_paths');
  if (deny) candidate.deny = deny;
  const body = pick(input, 'body', 'body_encoding');
  if (body) candidate.body = body;
  const parsed = ApiPluginSpecSchema.safeParse(candidate);
  if (!parsed.success) throw new Error(zodMessage(parsed.error));
  const spec: ApiPluginSpec = parsed.data;
  const hosts = apiPluginHosts(spec);
  const tool = apiPluginToolName(id);
  return {
    id,
    kind: 'connector',
    name,
    description,
    trustLevel: 'local',
    category: 'API',
    tags: ['api', 'api-plugin'],
    docsUrl: docs,
    runtime: { binding: API_PLUGIN_BINDING },
    permissions: { network: { hosts }, secrets: [KEY_FIELD], sideEffects: readOnly ? 'read' : 'external' },
    ui: {
      permissions: [
        { icon: '->', label: `Sends requests only to ${hosts.join(', ')}` },
        { icon: '=', label: readOnly ? 'Read-only: GET and HEAD requests only' : 'Reads run directly; writes ask first' },
      ],
    },
    contracts: { tools: [tool], connectors: [id] },
    ownership: { toolNamespaces: [`connector_${id}`], tools: [tool] },
    setup: {
      authType: 'api_key',
      docsUrl: keyUrl || docs,
      docsHint: text(pick(input, 'key_help', 'keyHelp'), 300) || `Create an API key in your ${name} account, then paste it here.`,
      fields: [{ key: KEY_FIELD, label: `${name} API key`, input: 'password', secret: true, required: true, help: `Only sent to ${hosts.join(', ')}.` }],
    },
    api: spec,
  };
}

function userPluginDir(id: string): string {
  return path.join(resolveUserPluginsDir(), id);
}

function readSidecar(id: string): Sidecar | null {
  try { return JSON.parse(fs.readFileSync(path.join(userPluginDir(id), SIDECAR), 'utf8')) as Sidecar; } catch { return null; }
}

/** True when `id` is an installed API plugin created by create_api (no hand-written code). */
export function isInstalledApiPlugin(id: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(userPluginDir(id), EXTENSION_DESCRIPTOR_FILENAME), 'utf8'));
    return manifest?.runtime?.binding === API_PLUGIN_BINDING && !manifest?.runtime?.entrypoint && Boolean(manifest?.api);
  } catch {
    return false;
  }
}

function skillMarkdown(id: string, name: string, baseUrl: string, raw: string): string {
  const body = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim().slice(0, MAX_SKILL_CHARS);
  const description = `${name} API reference for api_request(connector:"${id}"): endpoints, parameters and recipes. Use when calling or troubleshooting the ${name} API.`;
  return [
    '---',
    `name: ${id}-api`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    `# ${name} API (connector \`${id}\`)`,
    '',
    `Call \`api_request({connector: "${id}", method, path, query?, body?})\`. Base URL: ${baseUrl}. The key is added server-side; never ask for it in chat.`,
    '',
    body,
    '',
  ].join('\n');
}

export interface CreateApiPluginResult {
  id: string; tool: string; hosts: string[]; updated: boolean; skill?: string; warnings: string[];
}

export async function createApiPlugin(
  input: CreateApiPluginInput | Record<string, unknown>,
  options: { skill?: unknown; overwrite?: boolean; skills?: SkillInstaller } = {},
): Promise<CreateApiPluginResult> {
  const manifest = buildApiPluginManifest(input);
  const id = String(manifest.id);
  const name = String(manifest.name);
  parseExtensionDescriptor(manifest, '(create_api)');
  if (loadBundledExtensionDescriptors().some((d) => d.id === id)) {
    throw new Error(`"${id}" is a built-in Prometheus integration. Connect it with connection_ops(action:"connect", service:"${id}") instead.`);
  }
  const existingDir = userPluginDir(id);
  const updated = fs.existsSync(path.join(existingDir, EXTENSION_DESCRIPTOR_FILENAME));
  if (updated && !isInstalledApiPlugin(id)) throw new Error(`A different plugin named "${id}" is already installed. Pick another id.`);
  if (updated && options.overwrite !== true) {
    throw new Error(`API plugin "${id}" is already installed. Use it with api_request(connector:"${id}"), connect it with connection_ops(action:"connect", service:"${id}"), or pass overwrite:true to replace it (if hosts or auth change, the owner must save the key again).`);
  }
  const previous = readSidecar(id);
  installUserPlugin({ manifest });

  const warnings: string[] = [];
  const sidecar: Sidecar = { version: 1, ...(previous?.skill ? { skill: previous.skill } : {}) };
  const skillText = typeof options.skill === 'string' ? options.skill.trim() : '';
  if (skillText) {
    const skillId = `${id}-api`;
    if (!options.skills) warnings.push('Skill not saved: no skill manager in this context.');
    else if (options.skills.get?.(skillId) && previous?.skill !== skillId) warnings.push(`Skill not saved: a skill named ${skillId} already exists and this plugin does not own it.`);
    else {
      const skillDir = path.join(existingDir, 'skill');
      try {
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillMarkdown(id, name, String((manifest.api as ApiPluginSpec).baseUrl), skillText), 'utf8');
        const installed = await options.skills.importBundles(skillDir, { id: skillId, overwrite: true, mode: 'adapt', applySafeFixes: true });
        sidecar.skill = installed[0]?.id || skillId;
      } catch (err: any) {
        warnings.push(`Skill not saved: ${String(err?.message || err).slice(0, 200)}`);
      }
    }
  }
  fs.writeFileSync(path.join(existingDir, SIDECAR), JSON.stringify(sidecar, null, 2), 'utf8');
  return { id, tool: apiPluginToolName(id), hosts: apiPluginHosts(manifest.api as ApiPluginSpec), updated, ...(sidecar.skill ? { skill: sidecar.skill } : {}), warnings };
}

/**
 * Remove an API plugin and the skill it owns. Refuses while its connection is
 * still enabled so a saved key is never left behind. Returns null when `id`
 * is not an API plugin (so the caller can try other plugin kinds).
 */
export function removeApiPlugin(id: string, options: { skills?: Pick<SkillInstaller, 'deleteSkill'> } = {}): { id: string; removedSkill?: string } | null {
  const safeId = String(id || '').trim().toLowerCase();
  if (!API_PLUGIN_ID.test(safeId) || !isInstalledApiPlugin(safeId)) return null;
  const store = new ConnectionStore(getConfig().getConfigDir());
  const active = store.list().find((record) => (record.serviceId === safeId || record.pluginId === safeId) && record.enabled === true);
  if (active) {
    const name = getExtensionDescriptor(safeId, 'connector')?.name || safeId;
    throw new Error(`${name} is still connected. Disconnect it first (connection_ops action:"disconnect") so its saved key is removed, then uninstall.`);
  }
  const skill = readSidecar(safeId)?.skill;
  let removedSkill: string | undefined;
  if (skill && options.skills) {
    try { if (options.skills.deleteSkill(skill)) removedSkill = skill; } catch { /* reported as not removed */ }
  }
  removeUserPlugin(safeId);
  return { id: safeId, ...(removedSkill ? { removedSkill } : {}) };
}

/** Installed API plugins, for plugin_ops list. */
export function listApiPlugins(): Array<{ id: string; name: string; hosts: string[]; skill?: string }> {
  const dir = resolveUserPluginsDir();
  if (!fs.existsSync(dir)) return [];
  const rows: Array<{ id: string; name: string; hosts: string[]; skill?: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isInstalledApiPlugin(entry.name)) continue;
    const descriptor = getExtensionDescriptor(entry.name, 'connector');
    if (!descriptor?.api) continue;
    rows.push({ id: descriptor.id, name: descriptor.name, hosts: apiPluginHosts(descriptor.api), ...(readSidecar(entry.name)?.skill ? { skill: readSidecar(entry.name)!.skill } : {}) });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}
