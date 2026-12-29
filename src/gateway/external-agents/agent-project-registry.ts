/**
 * Projects a connected harness keeps in its OWN registry, for the new-chat project picker.
 *
 * Chat history alone misses projects the user added but has not chatted in, and Antigravity
 * and Cursor have no history folder Prometheus can group. Every read here is read-only and
 * best effort: a missing, locked or corrupt registry contributes nothing. Sign-in files
 * (auth.json and similar) are never opened. Codex, Claude Code and OpenClaw keep projects in
 * their general config file, so that text is read, but only folder paths, project names and
 * dates leave this module; nothing else is kept, logged or returned.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';
import type { AgentGroup } from '../imports/import-agents';

export interface RegisteredProject {
  path: string;
  name?: string;
  chatCount?: number;
  updatedAt?: number;
  /** Seen only as a chat's working folder, not added as a project. */
  fromChat?: boolean;
}

const MAX_REGISTRY_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const QUERY_TIMEOUT_MS = 5000;
/** Same platforms project-store treats as case-insensitive. */
export const FOLDS_CASE = process.platform === 'win32' || process.platform === 'darwin';

export function folderKey(folder: string): string {
  const resolved = path.resolve(folder).replace(/[\\/]+$/, '');
  return FOLDS_CASE ? resolved.toLowerCase() : resolved;
}

function baseName(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).pop() || folder;
}

async function readText(file: string): Promise<string> {
  try {
    const stat = await fs.promises.stat(file);
    return stat.isFile() && stat.size <= MAX_REGISTRY_BYTES ? await fs.promises.readFile(file, 'utf8') : '';
  } catch { return ''; }
}

async function readJson(file: string): Promise<any> {
  try { return JSON.parse(await readText(file)); } catch { return null; }
}

/** better-sqlite3 is synchronous and these databases can be large, so the query runs off the event loop. */
const QUERY_WORKER = `
const { parentPort, workerData } = require('worker_threads');
let db;
let rows = [];
try {
  db = new (require(workerData.driver))(workerData.file, { readonly: true, fileMustExist: true, timeout: 200 });
  rows = db.prepare(workerData.sql).all();
} catch {} finally { try { db && db.close(); } catch {} }
parentPort.postMessage(rows);
`;

async function readRows(file: string, sql: string): Promise<any[]> {
  if (!(await isFolderOrFile(file))) return [];
  let worker: Worker;
  try {
    worker = new Worker(QUERY_WORKER, { eval: true, execArgv: [], workerData: { driver: require.resolve('better-sqlite3'), file, sql } });
  } catch { return []; }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<any[]>((resolve) => {
      timer = setTimeout(() => resolve([]), QUERY_TIMEOUT_MS);
      worker.once('message', (rows) => resolve(Array.isArray(rows) ? rows : []));
      worker.once('error', () => resolve([]));
      worker.once('exit', () => resolve([]));
    });
  } finally {
    clearTimeout(timer);
    void worker.terminate();
  }
}

export async function isFolderOrFile(target: string, folder = false): Promise<boolean> {
  try { const stat = await fs.promises.stat(target); return folder ? stat.isDirectory() : stat.isFile(); } catch { return false; }
}

function uriToPath(uri: string): string {
  try { return uri.startsWith('file:') ? fileURLToPath(uri) : ''; } catch { return ''; }
}

async function codexProjects(home: string): Promise<RegisteredProject[]> {
  const root = process.env.CODEX_HOME || path.join(home, '.codex');
  const [state, toml] = await Promise.all([readJson(path.join(root, '.codex-global-state.json')), readText(path.join(root, 'config.toml'))]);
  const out: RegisteredProject[] = [];
  // Projects named in the Codex app.
  for (const project of Object.values<any>(state?.['local-projects'] || {})) {
    const roots = Array.isArray(project?.rootPaths) ? project.rootPaths : [];
    for (const folder of roots) out.push({ path: folder, name: roots.length === 1 ? project.name : undefined, updatedAt: Number(project.updatedAt) || 0 });
  }
  // Folders opened in the CLI: [projects.'C:\repo'] or [projects."C:\\repo"].
  for (const match of toml.matchAll(/^[ \t]*\[projects\.(?:'([^'\r\n]+)'|("(?:[^"\\\r\n]|\\.)+"))\]/gm)) {
    try { out.push({ path: match[1] ?? JSON.parse(match[2]) }); } catch { /* unreadable key */ }
  }
  return out;
}

async function claudeProjects(home: string): Promise<RegisteredProject[]> {
  const root = process.env.CLAUDE_CONFIG_DIR || home;
  const config = await readJson(path.join(root, '.claude.json'));
  return Object.keys(config?.projects || {}).map((folder) => ({ path: folder }));
}

async function hermesProjects(home: string): Promise<RegisteredProject[]> {
  const roots = [process.env.HERMES_HOME, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'hermes'), path.join(home, '.hermes')];
  const root = roots.find((dir) => dir && fs.existsSync(dir));
  if (!root) return [];
  const [named, sessions] = await Promise.all([readRows(path.join(root, 'projects.db'),
    `SELECT f.path AS path, p.name AS name, f.is_primary AS is_primary FROM project_folders f JOIN projects p ON p.id = f.project_id WHERE p.archived = 0 LIMIT ${MAX_ENTRIES}`),
  readRows(path.join(root, 'state.db'),
    `SELECT cwd AS path, COUNT(*) AS chats, MAX(started_at) AS at FROM (SELECT cwd, started_at FROM sessions ORDER BY started_at DESC LIMIT ${MAX_ENTRIES}) WHERE cwd <> '' GROUP BY cwd`)]);
  return [
    ...named.map((row) => ({ path: row.path, name: row.is_primary ? row.name : undefined })),
    ...sessions.map((row) => ({ path: row.path, chatCount: Number(row.chats) || 0, updatedAt: (Number(row.at) || 0) * 1000, fromChat: true })),
  ];
}

const JSON5_ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', 0: '\0' };
function json5String(token: string): string {
  return token.slice(1, -1).replace(/\\(?:u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[\s\S]))/g, (_all, u, x, char) =>
    (u || x ? String.fromCharCode(parseInt(u || x, 16)) : /[\r\n\u2028\u2029]/.test(char) ? '' : JSON5_ESCAPES[char] ?? char));
}

/**
 * `workspace` strings under the top-level `agents` key of a JSON5 config; comments are skipped.
 * An unclosed comment or string runs to its end instead of being retried, so any input is one pass.
 */
function openclawWorkspaces(text: string): string[] {
  const out: string[] = [];
  const stack: string[] = [];
  let last = '';
  let key = '';
  const unquote = (token: string) => (/^["']/.test(token) ? json5String(token) : token);
  for (const [token] of text.matchAll(/\/\/[^\n]*|\/\*(?:[\s\S]*?\*\/|[\s\S]*)|"(?:[^"\\\r\n]|\\(?:\r\n|[\s\S]))*"?|'(?:[^'\\\r\n]|\\(?:\r\n|[\s\S]))*'?|[A-Za-z_$][\w$]*|[{}[\]:,]/g)) {
    if (/^\/[/*]/.test(token)) continue;
    if (token === ':') key = unquote(last);
    else if (token === '{' || token === '[') { stack.push(key); key = ''; }
    else if (token === '}' || token === ']') { stack.pop(); key = ''; }
    else if (token === ',') key = '';
    else if (key === 'workspace' && stack[1] === 'agents' && /^["']/.test(token)) out.push(unquote(token));
    last = token;
  }
  return out;
}

async function openclawProjects(home: string): Promise<RegisteredProject[]> {
  const root = process.env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw');
  const text = await readText(process.env.OPENCLAW_CONFIG_PATH || path.join(root, 'openclaw.json'));
  return [path.join(root, 'workspace'), ...openclawWorkspaces(text)]
    .map((folder) => ({ path: folder.replace(/^~(?=$|[\\/])/, () => home) }));
}

/** VS Code based editors keep one workspace.json per opened folder. */
async function editorProjects(home: string, app: string): Promise<RegisteredProject[]> {
  const base = process.platform === 'win32' ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const root = path.join(base, app, 'User', 'workspaceStorage');
  const out: RegisteredProject[] = [];
  let ids: string[] = [];
  try { ids = await fs.promises.readdir(root); } catch { return out; }
  for (const id of ids.slice(0, MAX_ENTRIES)) {
    const folder = uriToPath(String((await readJson(path.join(root, id, 'workspace.json')))?.folder || ''));
    if (!folder) continue;
    const stat = await fs.promises.stat(path.join(root, id)).catch(() => null);
    out.push({ path: folder, updatedAt: stat?.mtimeMs || 0 });
  }
  return out;
}

async function antigravityProjects(home: string): Promise<RegisteredProject[]> {
  const rows = await readRows(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
    `SELECT workspace_uris AS uris, last_modified_time AS at FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ${MAX_ENTRIES}`);
  const out: RegisteredProject[] = await editorProjects(home, 'Antigravity');
  for (const row of rows) {
    // One chat can hold several folders: a JSON list, or plain URIs. A name may contain a comma or quote.
    const text = String(row.uris || '').trim();
    let uris: unknown;
    try { uris = JSON.parse(text); } catch { uris = text.split(/\s+|[,;](?=file:)/); }
    for (const uri of Array.isArray(uris) ? uris : [uris]) {
      if (typeof uri === 'string') out.push({ path: uriToPath(uri), chatCount: 1, updatedAt: Date.parse(row.at) || 0, fromChat: true });
    }
  }
  return out;
}

export async function listRegisteredProjects(agentId: string): Promise<RegisteredProject[]> {
  const home = os.homedir();
  try {
    switch (agentId) {
      case 'codex': return await codexProjects(home);
      case 'claude': return await claudeProjects(home);
      case 'hermes': return await hermesProjects(home);
      case 'openclaw': return await openclawProjects(home);
      case 'antigravity': return await antigravityProjects(home);
      case 'cursor': return await editorProjects(home, 'Cursor');
      default: return [];
    }
  } catch { return []; }
}

/** Codex saves lowercased Windows paths; show the folder's real casing. */
async function realCasing(folder: string): Promise<string> {
  if (!FOLDS_CASE) return folder;
  const real = await new Promise<string>((resolve) => fs.realpath.native(folder, (error, value) => resolve(error ? folder : value)));
  return real.toLowerCase() === folder.toLowerCase() ? real : folder;
}

/**
 * One entry per folder: chat history plus the harness's registry. Its project names win, and
 * registered projects come before folders that were only used by a chat; newest first in both.
 */
export async function mergeAgentProjects(history: AgentGroup[], registered: RegisteredProject[]): Promise<AgentGroup[]> {
  const home = folderKey(os.homedir());
  const merged = new Map<string, AgentGroup>();
  const pathless: AgentGroup[] = [];
  for (const group of history) {
    if (!group.path || !path.isAbsolute(group.path)) { pathless.push(group); continue; }
    const key = folderKey(group.path);
    const current = merged.get(key);
    if (!current) { merged.set(key, { ...group }); continue; }
    current.chatCount += group.chatCount;
    current.bytes += group.bytes;
    current.updatedAt = Math.max(current.updatedAt, group.updatedAt);
  }
  const fromHistory = new Set(merged.keys());
  const added = new Set<AgentGroup>();
  for (const project of registered.slice(0, MAX_ENTRIES)) {
    if (typeof project.path !== 'string' || !path.isAbsolute(project.path)) continue;
    const folder = path.resolve(project.path);
    const key = folderKey(folder);
    let group = merged.get(key);
    if (!group) {
      // Starting an agent once in the home folder registers it; that is not a project.
      if (key === home && !project.chatCount) continue;
      // Also rejects unusable paths, so one bad entry cannot fail the whole list.
      if (!(await isFolderOrFile(folder, true))) continue;
      const shown = await realCasing(folder);
      group = { key: `r:${key}`, kind: 'project', label: baseName(shown), path: shown, chatCount: 0, bytes: 0, updatedAt: 0 };
      merged.set(key, group);
    }
    if (!project.fromChat && key !== home) added.add(group);
    if (typeof project.name === 'string' && project.name.trim()) {
      group.kind = 'project';
      group.label = project.name.trim().slice(0, 200);
    }
    // History already counted those chats.
    if (!fromHistory.has(key)) group.chatCount += project.chatCount || 0;
    group.updatedAt = Math.max(group.updatedAt, project.updatedAt || 0);
  }
  return [...merged.values(), ...pathless].sort((a, b) => Number(added.has(b)) - Number(added.has(a)) || b.updatedAt - a.updatedAt || a.label.localeCompare(b.label));
}
