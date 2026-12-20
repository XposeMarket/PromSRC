import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfig } from '../config/config';
import { estimateTextTokensForModel } from './context/model-context';
import { appendContinuityToolObservation } from './audit/continuity';

export type ToolObservationStatus = 'ok' | 'error';

export interface ToolObservation {
  id: string;
  sessionId: string;
  turnId: string;
  stepNum: number;
  toolName: string;
  category: string;
  status: ToolObservationStatus;
  argsPreview: string;
  resultPreview: string;
  resultRawRef?: string;
  artifacts?: any[];
  pathsTouched?: string[];
  exitCode?: number;
  durationMs?: number;
  startedAt?: number;
  finishedAt?: number;
  /**
   * Retry status is only present when the caller has an explicit retry
   * signal. Do not infer it from the previous observation for a tool.
   */
  retry?: boolean;
  tokenEstimate?: {
    argsTokens: number;
    resultTokens: number;
    totalTokens: number;
    argsChars: number;
    resultChars: number;
    resultBytes: number;
    contextCostMicros?: number;
    directCostMicros?: number;
    totalCostMicros?: number;
    pricingSource?: string;
    pricingVersion?: string;
  };
  createdAt: number;
}

export interface ToolObservationUsageByTool {
  tool: string;
  calls: number;
  argsTokens: number;
  resultTokens: number;
  totalTokens: number;
  resultBytes: number;
}

export interface ToolObservationUsage {
  calls: number;
  successfulCalls: number;
  failedCalls: number;
  argsTokens: number;
  resultTokens: number;
  totalTokens: number;
  resultBytes: number;
  tools: ToolObservationUsageByTool[];
}

export interface ToolObservationSnapshot {
  observations: ToolObservation[];
  usage: ToolObservationUsage;
  storedObservationTokens: number;
}

export interface ObservationContextOptions {
  lookbackTurns?: number;
  maxChars?: number;
  maxObservations?: number;
  includeHeader?: boolean;
  includeTelemetry?: boolean;
}

const SECRET_KEY_RE = /(password|token|secret|api[_-]?key|authorization|credential|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)/i;

// Hub analytics requests commonly arrive together (tokens, tools, and model
// cards). Re-reading the complete observation corpus for each card turns a
// read-only dashboard into a multi-second event-loop stop. Keep one short-lived
// snapshot and invalidate it whenever this process appends a new observation.
// The TTL is deliberately short because external writers can update the store
// without going through persistToolObservations().
const ALL_OBSERVATIONS_CACHE_TTL_MS = 15_000;
let allObservationsCache: {
  root: string;
  limit: number;
  loadedAt: number;
  observations: ToolObservation[];
} | null = null;
let allObservationsCacheTimer: NodeJS.Timeout | null = null;

function clearAllObservationsCache(): void {
  if (allObservationsCacheTimer) clearTimeout(allObservationsCacheTimer);
  allObservationsCacheTimer = null;
  allObservationsCache = null;
}

function safeSessionFileName(sessionId: string): string {
  return String(sessionId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
}

function observationRoot(): string {
  return path.join(getConfig().getConfigDir(), 'tool-observations');
}

function observationJsonlPath(sessionId: string): string {
  return path.join(observationRoot(), `${safeSessionFileName(sessionId)}.jsonl`);
}

function rawRoot(sessionId: string): string {
  return path.join(observationRoot(), 'raw', safeSessionFileName(sessionId));
}

// Context-window reads need both a recent bounded slice and lifetime totals.
// Index each session file once per version so the dashboard never reparses an
// unbounded JSONL corpus on every refresh.
const TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT = 512;
const TOOL_OBSERVATION_CACHE_MAX_SESSIONS = 32;
const TOOL_OBSERVATION_CACHE_TTL_MS = 10 * 60 * 1000;
const TOOL_OBSERVATION_MAX_LINE_BYTES = 1 * 1024 * 1024;
const TOOL_OBSERVATION_ALL_MAX_BYTES = 64 * 1024 * 1024;

interface CachedToolObservationSnapshot {
  fileSize: number;
  mtimeMs: number;
  lastAccessAt: number;
  recentObservations: ToolObservation[];
  serializedJsonChars: number;
  storedTokensByTokenizer: Map<string, number>;
  totals: Omit<ToolObservationUsage, 'tools'>;
  byTool: Map<string, ToolObservationUsageByTool>;
}

const toolObservationSnapshotCache = new Map<string, CachedToolObservationSnapshot>();

function createEmptyToolObservationSnapshot(): CachedToolObservationSnapshot {
  return {
    fileSize: 0,
    mtimeMs: 0,
    lastAccessAt: 0,
    recentObservations: [],
    // JSON.stringify([]) includes the surrounding [] before the first
    // observation is indexed.
    serializedJsonChars: 2,
    storedTokensByTokenizer: new Map(),
    totals: {
      calls: 0,
      successfulCalls: 0,
      failedCalls: 0,
      argsTokens: 0,
      resultTokens: 0,
      totalTokens: 0,
      resultBytes: 0,
    },
    byTool: new Map(),
  };
}

/** Splits streamed UTF-8 text into JSONL lines; an over-long line is reported once as a truncated sample. */
function createJsonlLineSplitter(onLine: (line: string) => void): { push(text: string): void; end(): void } {
  let pending = '';
  let discardingOversizedLine = false;
  let oversizedSample = '';
  const emit = (line: string): void => {
    const value = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (value) onLine(value);
  };
  return {
    push(text: string): void {
      let remaining = text;
      while (remaining.length || pending.length || discardingOversizedLine) {
        if (discardingOversizedLine) {
          const newline = remaining.indexOf('\n');
          if (newline < 0) break;
          emit(`${oversizedSample} ...[truncated]`);
          oversizedSample = '';
          discardingOversizedLine = false;
          remaining = remaining.slice(newline + 1);
          continue;
        }
        pending += remaining;
        remaining = '';
        const newline = pending.indexOf('\n');
        if (newline >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          emit(line);
          continue;
        }
        if (Buffer.byteLength(pending, 'utf8') > TOOL_OBSERVATION_MAX_LINE_BYTES) {
          oversizedSample = Buffer.from(pending, 'utf8').subarray(0, TOOL_OBSERVATION_MAX_LINE_BYTES).toString('utf8');
          pending = '';
          discardingOversizedLine = true;
        }
        break;
      }
    },
    end(): void {
      if (!discardingOversizedLine && pending) emit(pending);
    },
  };
}

function forEachJsonlLineSync(filePath: string, onLine: (line: string) => void, maxBytes = Number.POSITIVE_INFINITY): number {
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const splitter = createJsonlLineSplitter(onLine);
  let position = 0;
  let bytesRead = 0;
  try {
    while (bytesRead < maxBytes) {
      const length = Math.min(buffer.length, maxBytes - bytesRead);
      const count = fs.readSync(fd, buffer, 0, length, position);
      if (!count) break;
      position += count;
      bytesRead += count;
      splitter.push(buffer.toString('utf8', 0, count));
    }
    splitter.end();
  } finally {
    fs.closeSync(fd);
  }
  return bytesRead;
}

/** forEachJsonlLineSync on fs.promises: same lines and byte accounting, one 64 KB chunk per event-loop turn. */
async function forEachJsonlLineAsync(filePath: string, onLine: (line: string) => void, maxBytes = Number.POSITIVE_INFINITY): Promise<number> {
  const handle = await fs.promises.open(filePath, 'r');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const splitter = createJsonlLineSplitter(onLine);
  let position = 0;
  let bytesRead = 0;
  try {
    while (bytesRead < maxBytes) {
      const length = Math.min(buffer.length, maxBytes - bytesRead);
      const { bytesRead: count } = await handle.read(buffer, 0, length, position);
      if (!count) break;
      position += count;
      bytesRead += count;
      splitter.push(buffer.toString('utf8', 0, count));
    }
    splitter.end();
  } finally {
    await handle.close();
  }
  return bytesRead;
}

function nonNegativeObservationNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function addObservationToSnapshotCache(cache: CachedToolObservationSnapshot, observation: ToolObservation): void {
  if (!observation || typeof observation !== 'object') return;
  const observationJson = JSON.stringify(observation);
  const previousCalls = cache.totals.calls;
  const estimate = observation.tokenEstimate;
  const argsTokens = nonNegativeObservationNumber(estimate?.argsTokens);
  const resultTokens = nonNegativeObservationNumber(estimate?.resultTokens);
  const recordedTotalTokens = nonNegativeObservationNumber(estimate?.totalTokens);
  const totalTokens = recordedTotalTokens || argsTokens + resultTokens;
  const resultBytes = nonNegativeObservationNumber(estimate?.resultBytes);
  cache.totals.calls += 1;
  cache.totals.successfulCalls += observation.status === 'ok' ? 1 : 0;
  cache.totals.failedCalls += observation.status === 'error' ? 1 : 0;
  cache.totals.argsTokens += argsTokens;
  cache.totals.resultTokens += resultTokens;
  cache.totals.totalTokens += totalTokens;
  cache.totals.resultBytes += resultBytes;
  if (typeof observationJson === 'string') {
    // JSON.stringify(observations) is the concatenation of each serialized
    // observation with commas, wrapped in [] brackets.
    cache.serializedJsonChars += observationJson.length + (previousCalls > 0 ? 1 : 0);
    cache.storedTokensByTokenizer.clear();
  }

  const name = String(observation.toolName || 'unknown_tool');
  const row = cache.byTool.get(name) || {
    tool: name,
    calls: 0,
    argsTokens: 0,
    resultTokens: 0,
    totalTokens: 0,
    resultBytes: 0,
  };
  row.calls += 1;
  row.argsTokens += argsTokens;
  row.resultTokens += resultTokens;
  row.totalTokens += totalTokens;
  row.resultBytes += resultBytes;
  cache.byTool.set(name, row);

  cache.recentObservations.push(observation);
  if (cache.recentObservations.length > TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT) {
    cache.recentObservations.splice(0, cache.recentObservations.length - TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT);
  }
}

function usageFromSnapshotCache(cache: CachedToolObservationSnapshot): ToolObservationUsage {
  return {
    ...cache.totals,
    tools: [...cache.byTool.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.tool.localeCompare(b.tool))
      .slice(0, 20)
      .map((row) => ({ ...row })),
  };
}

function estimateStoredObservationTokens(cache: CachedToolObservationSnapshot, tokenizer: any): number {
  const key = String(tokenizer || 'heuristic');
  const cached = cache.storedTokensByTokenizer.get(key);
  if (cached !== undefined) return cached;
  if (cache.serializedJsonChars <= 0) {
    cache.storedTokensByTokenizer.set(key, 0);
    return 0;
  }
  // A serialized observation is JSON/code-like, so use the same density
  // divisor as estimateTextTokensForModel's JSON path without retaining a
  // second copy of the complete serialized corpus.
  const tokens = Math.max(1, Math.ceil(cache.serializedJsonChars / 3.1));
  cache.storedTokensByTokenizer.set(key, tokens);
  return tokens;
}

function evictToolObservationSnapshotCache(now = Date.now()): void {
  for (const [filePath, cache] of toolObservationSnapshotCache) {
    if (now - cache.lastAccessAt > TOOL_OBSERVATION_CACHE_TTL_MS) toolObservationSnapshotCache.delete(filePath);
  }
  while (toolObservationSnapshotCache.size > TOOL_OBSERVATION_CACHE_MAX_SESSIONS) {
    const oldest = toolObservationSnapshotCache.keys().next().value;
    if (oldest === undefined) break;
    toolObservationSnapshotCache.delete(oldest);
  }
}

function touchToolObservationSnapshotCache(filePath: string, cache: CachedToolObservationSnapshot): void {
  cache.lastAccessAt = Date.now();
  // Map insertion order is the LRU order.
  toolObservationSnapshotCache.delete(filePath);
  toolObservationSnapshotCache.set(filePath, cache);
  evictToolObservationSnapshotCache(cache.lastAccessAt);
}

function snapshotFromCache(cache: CachedToolObservationSnapshot, maxObservations: number, tokenizer: any): ToolObservationSnapshot {
  return {
    observations: cache.recentObservations.slice(-maxObservations),
    usage: usageFromSnapshotCache(cache),
    storedObservationTokens: estimateStoredObservationTokens(cache, tokenizer),
  };
}

function rebuildToolObservationSnapshot(filePath: string, maxObservations: number, tokenizer: any): ToolObservationSnapshot {
  const cache = createEmptyToolObservationSnapshot();
  try {
    const stat = fs.statSync(filePath);
    cache.fileSize = stat.size;
    cache.mtimeMs = stat.mtimeMs;
    forEachJsonlLineSync(filePath, (line) => {
      try { addObservationToSnapshotCache(cache, JSON.parse(line) as ToolObservation); } catch {}
    });
    touchToolObservationSnapshotCache(filePath, cache);
  } catch {
    toolObservationSnapshotCache.delete(filePath);
  }
  return snapshotFromCache(cache, maxObservations, tokenizer);
}

/**
 * Returns recent observations plus lifetime usage totals for one session.
 * The JSONL file is indexed once per file version; local appends update an
 * already-warm index incrementally, while external changes rebuild it.
 */
export function readToolObservationSnapshot(sessionId: string, maxObservations = TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT, tokenizer: any = 'heuristic'): ToolObservationSnapshot {
  const filePath = observationJsonlPath(sessionId);
  const requestedLimit = Math.floor(Number(maxObservations));
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT, requestedLimit)
    : TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT;
  evictToolObservationSnapshotCache();
  let stat: fs.Stats | null = null;
  try { stat = fs.statSync(filePath); } catch {}
  if (!stat || !stat.isFile()) {
    const cached = toolObservationSnapshotCache.get(filePath);
    if (cached && cached.fileSize === 0 && cached.mtimeMs === 0) {
      touchToolObservationSnapshotCache(filePath, cached);
      return snapshotFromCache(cached, limit, tokenizer);
    }
    const empty = createEmptyToolObservationSnapshot();
    touchToolObservationSnapshotCache(filePath, empty);
    return snapshotFromCache(empty, limit, tokenizer);
  }
  const cached = toolObservationSnapshotCache.get(filePath);
  if (cached && cached.fileSize === stat.size && cached.mtimeMs === stat.mtimeMs) {
    touchToolObservationSnapshotCache(filePath, cached);
    return snapshotFromCache(cached, limit, tokenizer);
  }
  return rebuildToolObservationSnapshot(filePath, limit, tokenizer);
}

export function clearToolObservationSnapshotCache(sessionId: string): void {
  toolObservationSnapshotCache.delete(observationJsonlPath(sessionId));
}

export function getToolObservationCacheStatus(): { entries: number; recentObservationCount: number; maxEntries: number; maxRecentObservations: number; ttlMs: number } {
  evictToolObservationSnapshotCache();
  return {
    entries: toolObservationSnapshotCache.size,
    recentObservationCount: [...toolObservationSnapshotCache.values()].reduce((sum, cache) => sum + cache.recentObservations.length, 0),
    maxEntries: TOOL_OBSERVATION_CACHE_MAX_SESSIONS,
    maxRecentObservations: TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT,
    ttlMs: TOOL_OBSERVATION_CACHE_TTL_MS,
  };
}

function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth limit]';
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrubValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_RE.test(key) ? '***' : scrubValue(inner, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 3000) return `${value.slice(0, 3000)}\n[...truncated]`;
  return value;
}

function stringifyPreview(value: unknown, maxChars: number): string {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(scrubValue(value), null, 2);
  } catch {
    text = String(value || '');
  }
  text = text.replace(/\r\n/g, '\n').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n[...truncated]`;
}

function inferToolCategory(toolName: string): string {
  const name = String(toolName || '').trim();
  if (!name) return 'other';
  if (/^(terminal|shell|run_command|run_command_supervised|workspace_run|terminal_run|shell_command|start_process|process_)/.test(name)) return 'shell_process';
  if (/^(read|write|edit|list|delete|rename|copy|mkdir|stat|append|apply_patch|grep_|search_files|file_|source_|webui_source_)/.test(name)) return 'file';
  if (/^(shopping_search_products|web_search|web_fetch|download_)/.test(name)) return 'web';
  if (/^browser_/.test(name)) return 'browser';
  if (/^desktop_/.test(name)) return 'desktop';
  if (/^(memory_|persona_|write_note|schedule_memory)/.test(name)) return 'memory';
  if (/^skill_/.test(name)) return 'skill';
  if (/^(generate_image|generate_video|analyze_image|analyze_video|upload_image|fetch_image)/.test(name)) return 'media';
  if (/^(agent_|subagent_|bg_|start_task|task_control|complete_plan_step|step_complete)/.test(name)) return 'agent_task';
  if (/^(request_|approval_|propose_|grant_)/.test(name)) return 'approval';
  if (/^connector_/.test(name)) return 'connector';
  if (/^(creative_|canvas_|hyperframes_|vercel_)/.test(name)) return 'creative';
  return 'other';
}

// `cwd` is deliberately excluded: a command's working directory is where it
// ran, not a path it touched (it made every workspace_run report the repo root).
const PATH_FIELD_RE = /^(?:path|paths|file|files|filename|filenames|filepath|filepaths|(?:source|target|output|dest|destination)(?:_?path)?|(?:affected|allowed|approved|changed|modified|deleted|created)_?files?)$/i;
const COMMAND_FIELD_RE = /^(?:command|cmd|script|shell|stdout|stderr|result|content|message|text|prompt|query)$/i;
const SHELL_BODY_RE = /(?:\r?\n|&&|\|\||[|<>]|(?:^|\s)(?:add-content|set-content|out-file|convertto-json|invoke-[a-z]+|powershell(?:\.exe)?|pwsh|cmd(?:\.exe)?|bash|zsh|sh|node|npm|npx|python(?:\.exe)?|git|cargo|go|dotnet|pytest|tsc)\b|-command\b|@\s*['"])/i;

/**
 * A path field is the only place where a string may become paths_touched.
 *
 * Tool arguments also contain free-form command bodies, prompts, snippets and
 * result text. The old extractor classified any string with a slash or file
 * extension as a path, so a PowerShell script in `command` became a huge,
 * misleading `paths_touched` entry and was replayed into model context.
 */
function normalizePathCandidate(value: unknown): string {
  const original = String(value ?? '').trim();
  if (!original || original.length > 500) return '';
  if (/^(?:https?|file):\/\//i.test(original)) return '';
  if (/[\r\n]/.test(original) || SHELL_BODY_RE.test(original)) return '';
  const quoted = original.length >= 2
    && ((original.startsWith('"') && original.endsWith('"'))
      || (original.startsWith("'") && original.endsWith("'"))
      || (original.startsWith('`') && original.endsWith('`')));
  const candidate = (quoted ? original.slice(1, -1) : original).replace(/\s+/g, ' ').trim();
  if (!candidate || candidate.length > 400 || candidate.startsWith('-')) return '';
  // A bare filename is valid. Preserve legitimate paths containing spaces when
  // the first path segment is unambiguous, while rejecting e.g. "changed
  // src/a.ts" that merely contains a path-looking fragment.
  if (!quoted && /\s/.test(candidate)) {
    const firstSegment = candidate.split(/[\\/]/, 1)[0] || '';
    if (!/[\\/]/.test(candidate) || /\s/.test(firstSegment)) return '';
  }
  if (!quoted && !(/[\\/]/.test(candidate) || /^[^\\/\s]+\.[a-z0-9]{1,16}$/i.test(candidate))) return '';
  return candidate;
}

function safePathValues(values: unknown[], maxItems: number, maxChars = 180): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of Array.isArray(values) ? values : []) {
    const candidate = normalizePathCandidate(value);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(compactLine(candidate, maxChars));
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractPaths(value: unknown): string[] {
  const paths = new Set<string>();
  const visit = (node: unknown, depth = 0, pathValue = false): void => {
    if (depth > 5 || node == null) return;
    if (typeof node === 'string') {
      if (pathValue) {
        const candidate = normalizePathCandidate(node);
        if (candidate) paths.add(candidate);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 30)) visit(item, depth + 1, pathValue);
      return;
    }
    if (typeof node === 'object') {
      for (const [key, inner] of Object.entries(node as Record<string, unknown>)) {
        // Never walk free-form command/result strings. Nested objects are
        // still visited so `{artifact:{path:"..."}}` remains discoverable.
        if (COMMAND_FIELD_RE.test(key)) continue;
        visit(inner, depth + 1, PATH_FIELD_RE.test(key));
      }
    }
  };
  visit(value);
  return [...paths].slice(0, 12);
}

function maybePersistRawResult(sessionId: string, observationId: string, resultText: string): string | undefined {
  if (resultText.length <= 6000) return undefined;
  const dir = rawRoot(sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${observationId}.txt`;
  fs.writeFileSync(path.join(dir, fileName), resultText, 'utf-8');
  return `tool-observation-raw:${safeSessionFileName(sessionId)}/${fileName}`;
}

function normalizeCostMicros(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n);
}

function formatCostMicrosForTelemetry(value: unknown): string {
  const micros = normalizeCostMicros(value) || 0;
  const usd = micros / 1_000_000;
  if (usd <= 0) return '0';
  if (usd >= 1) return usd.toFixed(4);
  if (usd >= 0.01) return usd.toFixed(5);
  return usd.toFixed(7);
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 10_000) return `${Math.round(value / 1000)}k`;
  return Math.round(value).toLocaleString('en-US');
}

function compactLine(value: unknown, maxChars = 180): string {
  const text = String(value || '').replace(/\r/g, '').replace(/\s+/g, ' ').trim();
  if (!text || text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 14)).trimEnd()}...[truncated]`;
}

function uniqueCompact(values: Array<unknown>, maxItems: number, maxChars = 180): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const value = compactLine(raw, maxChars);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= maxItems) break;
  }
  return out;
}

function shouldShowObservationInSummary(obs: ToolObservation): boolean {
  if (obs.status === 'error') return true;
  if (obs.artifacts?.length || obs.pathsTouched?.length || obs.resultRawRef) return true;
  if (/(write|edit|delete|rename|copy|mkdir|append|apply_patch|patchset|replace|insert|run|start|build|test|browser_|desktop_)/i.test(obs.toolName)) {
    return true;
  }
  return false;
}

function isShellObservation(obs: ToolObservation): boolean {
  return obs.category === 'shell_process'
    || /^(?:terminal|shell|run_command|run_command_supervised|workspace_run|terminal_run|shell_command|start_process|process_)/i.test(String(obs.toolName || ''));
}

function formatObservationArgsForContext(obs: ToolObservation): string {
  if (!obs.argsPreview) return '';
  // Exact shell commands belong in the out-of-band observation record. Putting
  // them into restart/brain context both wastes budget and lets a multiline
  // script be mistaken for model instructions or a path list.
  return isShellObservation(obs)
    ? 'args: [shell command omitted; inspect the tool observation record for the exact command]'
    : `args: ${obs.argsPreview}`;
}

function formatObservationResultForContext(obs: ToolObservation): string {
  if (!obs.resultPreview) return '';
  if (isShellObservation(obs) && SHELL_BODY_RE.test(String(obs.resultPreview))) {
    return 'result: [shell output omitted; inspect the tool observation record for the exact output]';
  }
  return `result: ${obs.resultPreview}`;
}

function summarizeObservationForState(obs: ToolObservation): string {
  const bits = [
    `#${obs.stepNum}`,
    obs.toolName,
    obs.status === 'error' ? 'ERROR' : 'ok',
  ];
  const paths = safePathValues(obs.pathsTouched || [], 2, 120);
  if (paths.length) bits.push(`paths=${paths.join(', ')}`);
  if (Number.isFinite(Number(obs.exitCode))) bits.push(`exit=${obs.exitCode}`);
  if (Number.isFinite(Number(obs.durationMs))) bits.push(`${Math.round(Number(obs.durationMs))}ms`);
  if (obs.artifacts?.length) {
    const artifacts = uniqueCompact(obs.artifacts.map((a: any) => a?.path || a?.url || a?.id || a), 2, 120);
    if (artifacts.length) bits.push(`artifacts=${artifacts.join(', ')}`);
  }
  if (obs.status === 'error') {
    const detail = isShellObservation(obs) && SHELL_BODY_RE.test(String(obs.resultPreview || ''))
      ? '[shell error omitted; inspect the tool observation record]'
      : compactLine(obs.resultPreview, 180);
    if (detail) bits.push(`result=${detail}`);
  }
  if (obs.resultRawRef) bits.push(`raw=${obs.resultRawRef}`);
  return `- ${bits.join(' | ')}`;
}

export function createToolObservation(input: {
  sessionId: string;
  turnId: string;
  stepNum: number;
  toolName: string;
  args?: unknown;
  result?: unknown;
  error?: boolean;
  extra?: any;
  data?: any;
  artifacts?: any[];
  retry?: boolean;
}): ToolObservation {
  const id = `toolobs_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const resultText = String(input.result || '');
  const argsText = stringifyPreview(input.args || {}, 50_000);
  const envelopeRawRef = String(input.extra?.toolResultEnvelope?.rawRef || '').trim();
  const rawRef = envelopeRawRef || maybePersistRawResult(input.sessionId, id, resultText);
  const pathsTouched = [...new Set([...extractPaths(input.args), ...extractPaths(input.data), ...extractPaths(input.extra)])].slice(0, 12);
  const exitCode = Number(input.extra?.exitCode ?? input.data?.exitCode);
  const telemetry = input.extra?.telemetry || input.data?.telemetry || {};
  const durationMs = Number(telemetry.durationMs ?? input.extra?.durationMs ?? input.data?.durationMs);
  const startedAt = Number(telemetry.startedAt ?? input.extra?.startedAt ?? input.data?.startedAt);
  const finishedAt = Number(telemetry.finishedAt ?? input.extra?.finishedAt ?? input.data?.finishedAt);
  const argsTokens = Number.isFinite(Number(telemetry.argsTokens)) ? Number(telemetry.argsTokens) : estimateTextTokensForModel(argsText, 'openai');
  const resultTokens = Number.isFinite(Number(telemetry.resultTokens)) ? Number(telemetry.resultTokens) : estimateTextTokensForModel(resultText, 'openai');
  const argsChars = Number.isFinite(Number(telemetry.argsChars)) ? Number(telemetry.argsChars) : argsText.length;
  const resultChars = Number.isFinite(Number(telemetry.resultChars)) ? Number(telemetry.resultChars) : resultText.length;
  const resultBytes = Number.isFinite(Number(telemetry.resultBytes)) ? Number(telemetry.resultBytes) : Buffer.byteLength(resultText, 'utf8');
  const contextCostMicros = normalizeCostMicros(telemetry.contextCostMicros ?? telemetry.context_cost_micros);
  const directCostMicros = normalizeCostMicros(
    telemetry.directCostMicros
    ?? telemetry.direct_cost_micros
    ?? telemetry.costMicros
    ?? telemetry.cost_micros
    ?? input.extra?.costMicros
    ?? input.extra?.cost_micros
    ?? input.data?.costMicros
    ?? input.data?.cost_micros,
  );
  const totalCostMicros = normalizeCostMicros(
    telemetry.totalCostMicros
    ?? telemetry.total_cost_micros
    ?? ((contextCostMicros || directCostMicros) ? (contextCostMicros || 0) + (directCostMicros || 0) : undefined),
  );
  return {
    id,
    sessionId: input.sessionId,
    turnId: input.turnId,
    stepNum: input.stepNum,
    toolName: input.toolName,
    category: inferToolCategory(input.toolName),
    status: input.error ? 'error' : 'ok',
    argsPreview: stringifyPreview(input.args || {}, 900),
    resultPreview: stringifyPreview(resultText, input.error ? 1800 : 1000),
    resultRawRef: rawRef,
    artifacts: Array.isArray(input.artifacts) && input.artifacts.length ? input.artifacts.slice(0, 10) : undefined,
    pathsTouched: pathsTouched.length ? pathsTouched : undefined,
    exitCode: Number.isFinite(exitCode) ? exitCode : undefined,
    durationMs: Number.isFinite(durationMs) ? durationMs : undefined,
    startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
    finishedAt: Number.isFinite(finishedAt) ? finishedAt : undefined,
    retry: typeof input.retry === 'boolean'
      ? input.retry
      : typeof input.extra?.retry === 'boolean'
        ? input.extra.retry
        : typeof input.data?.retry === 'boolean'
          ? input.data.retry
          : typeof telemetry.retry === 'boolean'
            ? telemetry.retry
            : undefined,
    tokenEstimate: {
      argsTokens,
      resultTokens,
      totalTokens: argsTokens + resultTokens,
      argsChars,
      resultChars,
      resultBytes,
      contextCostMicros,
      directCostMicros,
      totalCostMicros,
      pricingSource: telemetry.pricingSource || telemetry.pricing_source,
      pricingVersion: telemetry.pricingVersion || telemetry.pricing_version,
    },
    createdAt: Date.now(),
  };
}

export function createToolObservationsFromResults(sessionId: string, turnId: string, toolResults: Array<any> = []): ToolObservation[] {
  return toolResults.map((r, idx) => createToolObservation({
    sessionId,
    turnId,
    stepNum: Number(r?.stepNum || idx + 1),
    toolName: String(r?.name || r?.action || 'unknown_tool'),
    args: r?.args,
    result: r?.result ?? r?.stdout ?? r?.data ?? r?.error ?? '',
    error: Boolean(r?.error || r?.success === false),
    extra: r?.extra,
    data: r?.data,
    artifacts: r?.artifacts,
    retry: typeof r?.retry === 'boolean' ? r.retry : undefined,
  }));
}

export function persistToolObservations(sessionId: string, observations: ToolObservation[]): void {
  if (!observations.length) return;
  const filePath = observationJsonlPath(sessionId);
  let before: { size: number; mtimeMs: number } = { size: 0, mtimeMs: 0 };
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile()) before = { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {}
  clearAllObservationsCache();
  // Commit the recovery-safe audit hint before canonical persistence so a hard
  // crash between these writes still leaves continuity evidence.
  for (const observation of observations) appendContinuityToolObservation(observation);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, observations.map((obs) => JSON.stringify(obs)).join('\n') + '\n', 'utf-8');
  try {
    const stat = fs.statSync(filePath);
    const cached = toolObservationSnapshotCache.get(filePath);
    if (cached && cached.fileSize === before.size && cached.mtimeMs === before.mtimeMs) {
      for (const observation of observations) addObservationToSnapshotCache(cached, observation);
      cached.fileSize = stat.size;
      cached.mtimeMs = stat.mtimeMs;
      touchToolObservationSnapshotCache(filePath, cached);
    } else {
      toolObservationSnapshotCache.delete(filePath);
    }
  } catch {
    toolObservationSnapshotCache.delete(filePath);
  }
}

export function persistToolResultsAsObservations(sessionId: string, turnId: string, toolResults: Array<any> = []): ToolObservation[] {
  const observations = createToolObservationsFromResults(sessionId, turnId, toolResults);
  persistToolObservations(sessionId, observations);
  return observations;
}

function readToolObservationsFromDisk(sessionId: string, maxObservations: number): ToolObservation[] {
  const filePath = observationJsonlPath(sessionId);
  if (!fs.existsSync(filePath)) return [];
  const out: ToolObservation[] = [];
  const limit = Math.max(1, maxObservations);
  forEachJsonlLineSync(filePath, (line) => {
    try {
      out.push(JSON.parse(line) as ToolObservation);
      if (out.length > limit) out.splice(0, out.length - limit);
    } catch {}
  });
  return out;
}

export function readToolObservations(sessionId: string, maxObservations = 80): ToolObservation[] {
  const requestedLimit = Math.floor(Number(maxObservations));
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 80;
  // Context consumers use the bounded snapshot. Larger callers, such as the
  // benchmark report, retain their larger recent-window semantics without
  // forcing those objects into the lifetime cache.
  return limit <= TOOL_OBSERVATION_SNAPSHOT_RECENT_LIMIT
    ? readToolObservationSnapshot(sessionId, limit).observations
    : readToolObservationsFromDisk(sessionId, limit);
}

export function buildToolBenchmarkAggregate(sessionId: string, maxObservations = 5000): Record<string, any> {
  const observations = readToolObservations(sessionId, Math.max(1, Math.min(20_000, maxObservations)))
    .sort((a, b) => a.createdAt - b.createdAt);
  const percentile = (values: number[], p: number) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]);
  };
  const buckets = new Map<string, any>();
  const actionBuckets = new Map<string, any>();
  for (const obs of observations) {
    const args = (() => { try { return JSON.parse(obs.argsPreview || '{}'); } catch { return {}; } })();
    const action = String(args?.action || '').trim() || '(none)';
    for (const [key, map] of [[obs.toolName, buckets], [`${obs.toolName}:${action}`, actionBuckets]] as const) {
      const bucket = map.get(key) || { calls: 0, successes: 0, failures: 0, retries: 0 as number | null, retryObservability: 'explicit' as 'explicit' | 'unavailable', toolExecutionMs: 0, argumentTokens: 0, resultTokens: 0, contextTokens: 0, estimatedCostMicros: 0, durations: [] as number[] };
      bucket.calls++;
      bucket.successes += obs.status === 'ok' ? 1 : 0;
      bucket.failures += obs.status === 'error' ? 1 : 0;
      if (typeof obs.retry === 'boolean') {
        if (bucket.retries !== null && obs.retry) bucket.retries++;
      } else {
        bucket.retries = null;
        bucket.retryObservability = 'unavailable';
      }
      const duration = Number(obs.durationMs || 0);
      bucket.toolExecutionMs += duration;
      if (duration > 0) bucket.durations.push(duration);
      bucket.argumentTokens += Number(obs.tokenEstimate?.argsTokens || 0);
      bucket.resultTokens += Number(obs.tokenEstimate?.resultTokens || 0);
      bucket.contextTokens += Number(obs.tokenEstimate?.totalTokens || 0);
      bucket.estimatedCostMicros += Number(obs.tokenEstimate?.totalCostMicros || obs.tokenEstimate?.contextCostMicros || 0);
      map.set(key, bucket);
    }
  }
  const finishBuckets = (map: Map<string, any>) => Object.fromEntries([...map.entries()].map(([key, value]) => [key, { ...value, p50Ms: percentile(value.durations, 0.5), p95Ms: percentile(value.durations, 0.95), durations: undefined }]));
  const durations = observations.map((obs) => Number(obs.durationMs || 0)).filter((value) => value > 0);
  let retries: number | null = 0;
  let retryObservability: 'explicit' | 'unavailable' = 'explicit';
  for (const obs of observations) {
    if (typeof obs.retry === 'boolean') {
      if (retries !== null && obs.retry) retries++;
    } else {
      retries = null;
      retryObservability = 'unavailable';
    }
  }
  const startedAtMs = observations.length ? Math.min(...observations.map((obs) => Number(obs.startedAt || obs.createdAt))) : 0;
  const completedAtMs = observations.length ? Math.max(...observations.map((obs) => Number(obs.finishedAt || obs.createdAt))) : 0;
  const largestPayloads = [...observations].sort((a, b) => Number(b.tokenEstimate?.resultBytes || 0) - Number(a.tokenEstimate?.resultBytes || 0)).slice(0, 10).map((obs) => ({ tool: obs.toolName, action: (() => { try { return JSON.parse(obs.argsPreview || '{}')?.action || null; } catch { return null; } })(), resultBytes: obs.tokenEstimate?.resultBytes || 0, resultTokens: obs.tokenEstimate?.resultTokens || 0, status: obs.status }));
  return {
    startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null,
    completedAt: completedAtMs ? new Date(completedAtMs).toISOString() : null,
    wallClockMs: Math.max(0, completedAtMs - startedAtMs),
    toolExecutionMs: observations.reduce((sum, obs) => sum + Number(obs.durationMs || 0), 0),
    calls: observations.length,
    successes: observations.filter((obs) => obs.status === 'ok').length,
    failures: observations.filter((obs) => obs.status === 'error').length,
    retries,
    retryObservability,
    argumentTokens: observations.reduce((sum, obs) => sum + Number(obs.tokenEstimate?.argsTokens || 0), 0),
    resultTokens: observations.reduce((sum, obs) => sum + Number(obs.tokenEstimate?.resultTokens || 0), 0),
    contextTokens: observations.reduce((sum, obs) => sum + Number(obs.tokenEstimate?.totalTokens || 0), 0),
    estimatedCostUsd: observations.reduce((sum, obs) => sum + Number(obs.tokenEstimate?.totalCostMicros || obs.tokenEstimate?.contextCostMicros || 0), 0) / 1_000_000,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    byTool: finishBuckets(buckets),
    byAction: finishBuckets(actionBuckets),
    largestPayloads,
    errorTaxonomy: observations.filter((obs) => obs.status === 'error').reduce((acc: Record<string, number>, obs) => { const key = obs.category || 'unknown'; acc[key] = (acc[key] || 0) + 1; return acc; }, {}),
  };
}

/** Shared cache key/limit/slice logic for the sync and async all-observation readers. */
function cachedAllObservations(root: string, limit: number): ToolObservation[] | null {
  if (
    allObservationsCache
    && allObservationsCache.root === root
    && allObservationsCache.limit >= limit
    && Date.now() - allObservationsCache.loadedAt < ALL_OBSERVATIONS_CACHE_TTL_MS
  ) {
    const cached = allObservationsCache.observations;
    return cached.length > limit ? cached.slice(cached.length - limit) : cached.slice();
  }
  return null;
}

function storeAllObservations(root: string, limit: number, out: ToolObservation[]): ToolObservation[] {
  out.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  const bounded = out.length > limit ? out.slice(out.length - limit) : out;
  allObservationsCache = { root, limit, loadedAt: Date.now(), observations: bounded };
  allObservationsCacheTimer = setTimeout(clearAllObservationsCache, ALL_OBSERVATIONS_CACHE_TTL_MS);
  allObservationsCacheTimer.unref?.();
  return bounded;
}

const allObservationsLimit = (maxObservations: number) => Math.max(1, Math.min(250_000, Math.floor(Number(maxObservations || 50_000))));

export function readAllToolObservations(maxObservations = 50_000): ToolObservation[] {
  try {
    const root = observationRoot();
    const limit = allObservationsLimit(maxObservations);
    const cached = cachedAllObservations(root, limit);
    if (cached) return cached;
    if (!fs.existsSync(root)) return [];
    const files = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(root, entry.name));
    const out: ToolObservation[] = [];
    let bytesRead = 0;
    for (const filePath of files) {
      if (bytesRead >= TOOL_OBSERVATION_ALL_MAX_BYTES) break;
      bytesRead += forEachJsonlLineSync(filePath, (line) => {
        try { out.push(JSON.parse(line) as ToolObservation); } catch {}
      }, TOOL_OBSERVATION_ALL_MAX_BYTES - bytesRead);
    }
    return storeAllObservations(root, limit, out).slice();
  } catch {
    return [];
  }
}

let allObservationsLoad: { root: string; limit: number; promise: Promise<ToolObservation[]> } | null = null;

/**
 * readAllToolObservations without blocking the event loop: the same files, byte cap, order, cache and
 * failure behavior (any unreadable file yields []), read with fs.promises one 64 KB chunk per turn.
 * The sync reader blocked the gateway ~1.2 s per Hub load (64 MB over ~2,350 files, Nov 28 2026).
 * Overlapping callers share one load.
 */
export async function readAllToolObservationsAsync(maxObservations = 50_000): Promise<ToolObservation[]> {
  try {
    const root = observationRoot();
    const limit = allObservationsLimit(maxObservations);
    const cached = cachedAllObservations(root, limit);
    if (cached) return cached;
    const running = allObservationsLoad && allObservationsLoad.root === root && allObservationsLoad.limit >= limit ? allObservationsLoad.promise : null;
    const promise = running || (async () => {
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(root, { withFileTypes: true }); }
      catch (error: any) { if (error?.code === 'ENOENT') return []; throw error; }
      const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl')).map((entry) => path.join(root, entry.name));
      const out: ToolObservation[] = [];
      let bytesRead = 0;
      for (const filePath of files) {
        if (bytesRead >= TOOL_OBSERVATION_ALL_MAX_BYTES) break;
        bytesRead += await forEachJsonlLineAsync(filePath, (line) => {
          try { out.push(JSON.parse(line) as ToolObservation); } catch {}
        }, TOOL_OBSERVATION_ALL_MAX_BYTES - bytesRead);
      }
      return storeAllObservations(root, limit, out);
    })();
    if (!running) allObservationsLoad = { root, limit, promise };
    try {
      const loaded = await promise;
      return loaded.length > limit ? loaded.slice(loaded.length - limit) : loaded.slice();
    } finally {
      if (allObservationsLoad?.promise === promise) allObservationsLoad = null;
    }
  } catch {
    return [];
  }
}

function observationPriority(obs: ToolObservation, newestTurnId: string): number {
  let score = 0;
  if (obs.turnId === newestTurnId) score += 30;
  if (obs.status === 'error') score += 80;
  if (obs.category === 'approval') score += 70;
  if (obs.category === 'file') score += /write|edit|delete|rename|copy|mkdir|append|apply_patch/i.test(obs.toolName) ? 55 : 18;
  if (obs.category === 'shell_process') score += obs.status === 'error' ? 40 : 22;
  if (obs.category === 'browser' || obs.category === 'desktop') score += 24;
  if (obs.artifacts?.length) score += 35;
  if (obs.resultRawRef) score += 8;
  score += Math.min(25, Math.floor((obs.createdAt || 0) / 1000) % 25);
  return score;
}

export function formatToolObservationsForContext(observations: ToolObservation[], opts: ObservationContextOptions = {}): string {
  if (!observations.length) return '';
  const includeHeader = opts.includeHeader !== false;
  const maxChars = Number.isFinite(Number(opts.maxChars)) && Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 8000;
  const maxObservations = Math.max(1, Math.min(60, Math.floor(Number(opts.maxObservations || 24))));
  const includeTelemetry = opts.includeTelemetry === true;
  const newestTurnId = observations[observations.length - 1]?.turnId || '';
  const ranked = [...observations]
    .sort((a, b) => observationPriority(b, newestTurnId) - observationPriority(a, newestTurnId) || b.createdAt - a.createdAt)
    .slice(0, maxObservations)
    .sort((a, b) => a.createdAt - b.createdAt);
  const blocks = ranked.map((obs) => {
    const paths = safePathValues(obs.pathsTouched || [], 12, 180);
    const lines = [
      `--- observation ${obs.stepNum}: ${obs.toolName} (${obs.category}, ${obs.status}) ---`,
      paths.length ? `paths: ${paths.join(', ')}` : '',
      obs.artifacts?.length ? `artifacts: ${obs.artifacts.map((a: any) => String(a?.path || a?.url || a?.id || a).slice(0, 180)).join(', ')}` : '',
      Number.isFinite(Number(obs.exitCode)) ? `exit_code: ${obs.exitCode}` : '',
      includeTelemetry && Number.isFinite(Number(obs.durationMs)) ? `duration_ms: ${obs.durationMs}` : '',
      includeTelemetry && obs.tokenEstimate
        ? [
          `token_estimate: args=${obs.tokenEstimate.argsTokens}`,
          `result=${obs.tokenEstimate.resultTokens}`,
          `total=${obs.tokenEstimate.totalTokens}`,
          `result_bytes=${obs.tokenEstimate.resultBytes}`,
          `context_cost_est_usd=${formatCostMicrosForTelemetry(obs.tokenEstimate.contextCostMicros)}`,
          obs.tokenEstimate.directCostMicros ? `direct_cost_est_usd=${formatCostMicrosForTelemetry(obs.tokenEstimate.directCostMicros)}` : '',
          `total_cost_est_usd=${formatCostMicrosForTelemetry(obs.tokenEstimate.totalCostMicros)}`,
          obs.tokenEstimate.pricingSource ? `pricing_source=${obs.tokenEstimate.pricingSource}` : '',
        ].filter(Boolean).join(', ')
        : '',
      formatObservationArgsForContext(obs),
      formatObservationResultForContext(obs),
      obs.resultRawRef ? `raw_ref: ${obs.resultRawRef}` : '',
    ].filter(Boolean);
    return lines.join('\n');
  });
  const block = `${includeHeader ? '[RECENT_TOOL_OBSERVATIONS]\n' : ''}${blocks.join('\n\n')}`;
  return block.length <= maxChars ? block : `${block.slice(0, maxChars)}\n[...tool observations truncated]`;
}

export function formatToolStateSummaryForContext(observations: ToolObservation[], opts: ObservationContextOptions = {}): string {
  if (!observations.length) return '';
  const includeHeader = opts.includeHeader !== false;
  const requestedMaxChars = Number.isFinite(Number(opts.maxChars)) && Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 1800;
  const maxChars = Math.max(800, Math.min(2400, Math.floor(requestedMaxChars)));
  const maxObservations = Math.max(1, Math.min(16, Math.floor(Number(opts.maxObservations || 10))));
  const includeTelemetry = opts.includeTelemetry !== false;
  const sorted = [...observations].sort((a, b) => a.createdAt - b.createdAt);
  const turnIdCount = new Set(sorted.map((obs) => obs.turnId).filter(Boolean)).size || 1;
  const errors = sorted.filter((obs) => obs.status === 'error');
  const rawRefs = sorted.filter((obs) => obs.resultRawRef).length;
  const artifacts = uniqueCompact(sorted.flatMap((obs) => obs.artifacts || []).map((a: any) => a?.path || a?.url || a?.id || a), 6, 140);
  const paths = safePathValues(sorted.flatMap((obs) => obs.pathsTouched || []).reverse(), 10, 140);

  let totalDurationMs = 0;
  let totalArgsTokens = 0;
  let totalResultTokens = 0;
  let totalContextCostMicros = 0;
  const toolCounts = new Map<string, { calls: number; errors: number; tokens: number }>();
  for (const obs of sorted) {
    if (Number.isFinite(Number(obs.durationMs))) totalDurationMs += Number(obs.durationMs);
    totalArgsTokens += Number(obs.tokenEstimate?.argsTokens || 0);
    totalResultTokens += Number(obs.tokenEstimate?.resultTokens || 0);
    totalContextCostMicros += Number(obs.tokenEstimate?.contextCostMicros || 0);
    const current = toolCounts.get(obs.toolName) || { calls: 0, errors: 0, tokens: 0 };
    current.calls += 1;
    current.errors += obs.status === 'error' ? 1 : 0;
    current.tokens += Number(obs.tokenEstimate?.totalTokens || 0);
    toolCounts.set(obs.toolName, current);
  }

  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens || b[1].calls - a[1].calls || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([tool, info]) => `${tool} ${info.calls}x${info.errors ? `/${info.errors}err` : ''}${info.tokens ? ` ${formatCompactNumber(info.tokens)}tok` : ''}`);

  // Keep the complete error count, but render each recent failure once.
  const recentErrors = errors.slice(-4);
  const shownErrors = new Set(recentErrors.map(obs => obs.id));
  const noteworthy = sorted
    .filter(obs => !shownErrors.has(obs.id) && shouldShowObservationInSummary(obs))
    .slice(-maxObservations)
    .map(summarizeObservationForState);

  const latest = sorted[sorted.length - 1];
  const lines = [
    includeHeader ? '[TOOL_STATE_SUMMARY]' : '',
    `scope: ${formatCompactNumber(sorted.length)} observed call(s) across ${formatCompactNumber(turnIdCount)} turn(s); full raw observations stay out-of-band in tool-observation storage.`,
    includeTelemetry
      ? `totals: errors=${errors.length}, elapsed_ms=${Math.round(totalDurationMs)}, context_tokens=${formatCompactNumber(totalArgsTokens + totalResultTokens)}, result_tokens=${formatCompactNumber(totalResultTokens)}, context_cost_est_usd=${formatCostMicrosForTelemetry(totalContextCostMicros)}`
      : `totals: errors=${errors.length}`,
    topTools.length ? `top_tools: ${topTools.join('; ')}` : '',
    paths.length ? `paths_touched: ${paths.join('; ')}` : '',
    artifacts.length ? `artifacts: ${artifacts.join('; ')}` : '',
    rawRefs ? `raw_results: ${rawRefs} oversized result(s) saved out-of-band; use raw refs/tool observation API only if exact payload is needed.` : '',
    latest ? `latest: #${latest.stepNum} ${latest.toolName} ${latest.status}` : '',
    errors.length ? 'recent_errors:\n' + recentErrors.map(summarizeObservationForState).join('\n') : '',
    noteworthy.length ? 'noteworthy_recent:\n' + noteworthy.join('\n') : '',
  ].filter(Boolean);

  const block = lines.join('\n');
  return block.length <= maxChars ? block : `${block.slice(0, maxChars).trimEnd()}\n[...tool state summary truncated]`;
}

export function getRecentToolObservationsForContext(sessionId: string, opts: ObservationContextOptions = {}): string {
  const lookbackTurns = Math.max(1, Math.min(20, Math.floor(Number(opts.lookbackTurns || 5))));
  const observations = readToolObservations(sessionId, lookbackTurns * 20);
  if (!observations.length) return '';
  const turnIds = [...new Set(observations.map((obs) => obs.turnId).filter(Boolean))].slice(-lookbackTurns);
  const filtered = observations.filter((obs) => turnIds.includes(obs.turnId));
  return formatToolObservationsForContext(filtered, opts);
}

export function getRecentToolStateSummaryForContext(sessionId: string, opts: ObservationContextOptions = {}): string {
  const lookbackTurns = Math.max(1, Math.min(20, Math.floor(Number(opts.lookbackTurns || 3))));
  const observations = readToolObservations(sessionId, lookbackTurns * 20);
  if (!observations.length) return '';
  const turnIds = [...new Set(observations.map((obs) => obs.turnId).filter(Boolean))].slice(-lookbackTurns);
  const filtered = observations.filter((obs) => turnIds.includes(obs.turnId));
  return formatToolStateSummaryForContext(filtered, opts);
}
