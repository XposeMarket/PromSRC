import fs from 'fs';
import { createHash } from 'crypto';
import { ensureSessionUsageIndex, readIndexedSessionUsage, readIndexedSessionUsageSince, readIndexedUsageTotalsSince, readRecentUsage, readUsageRange, resetSessionUsageIndexes, scanRecentUsage, scanUsageRange } from './model-usage-index';
import path from 'path';
import type { SessionUsageCursor, UsageLifetimeTotal } from './model-usage-index';
import { getConfig } from '../config/config';
import type { ChatMessage, ContentPart, ModelUsage } from './LLMProvider';
import { estimateModelUsageCost, getPricingSnapshot, usageRowCostMicros } from './model-pricing';

export interface ModelUsageEvent {
  timestamp: string;
  /** Opaque chat/tool correlation ID; never a prompt, token, or credential. */
  traceId?: string;
  provider: string;
  model: string;
  requestedModel?: string;
  actualModel?: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  accountId?: string;
  callType: 'chat' | 'generate';
  sessionId?: string;
  agentId?: string;
  taskId?: string;
  runId?: string;
  teamId?: string;
  jobId?: string;
  attempt?: number;
  phase?: 'queue' | 'model' | 'tool' | 'synthesis' | 'delivery' | 'unknown';
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
  totalTokens: number;
  source: 'provider' | 'estimated';
  inputCostMicros?: number;
  outputCostMicros?: number;
  reasoningCostMicros?: number;
  cacheReadCostMicros?: number;
  cacheWriteCostMicros?: number;
  totalCostMicros?: number;
  pricingSource?: string;
  pricingVersion?: string;
  durationMs?: number;
  estimatedMessageInputTokens?: number;
  estimatedSystemPromptTokens?: number;
  estimatedConversationTokens?: number;
  estimatedToolSchemaTokens?: number;
  estimatedProviderInputTokens?: number;
  /** Number of tool definitions sent with this call. */
  toolSchemaCount?: number;
  /** Largest tool definitions in this call as [name, estimatedTokens]. */
  toolSchemaTop?: Array<[string, number]>;
  promptManifestId?: string;
  promptManifestHash?: string;
  promptManifestVersion?: number;
  runtimeRole?: string;
  executionMode?: string;
  systemSegmentIds?: string[];
  activeToolCategories?: string[];
}

export interface ModelUsageLogCursor {
  filePath: string;
  byteOffset: number;
  /** Detect replacement even when a rotated file has grown past the old offset. */
  identity?: string;
}

function usageLogPath(): string {
  try {
    return path.join(getConfig().getConfigDir(), 'model-usage.jsonl');
  } catch {
    return path.join(process.cwd(), '.prometheus', 'model-usage.jsonl');
  }
}

function normalizeCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normalizeCostMicros(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function contentToString(content: string | ContentPart[] | null | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content.map((part: any) => {
    if (part?.type === 'text') return String(part.text || '');
    if (part?.type === 'image_url') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
}

export function estimateTextTokens(text: unknown): number {
  const value = String(text || '');
  if (!value) return 0;
  return Math.max(1, Math.ceil(value.length / 4));
}

export function estimateMessagesTokens(messages: ChatMessage[] | Array<any> | undefined): number {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((sum, message: any) => {
    const roleCost = estimateTextTokens(message?.role || '');
    const contentCost = estimateTextTokens(contentToString(message?.content));
    const toolCost = Array.isArray(message?.tool_calls)
      ? estimateTextTokens(JSON.stringify(message.tool_calls))
      : 0;
    return sum + roleCost + contentCost + toolCost;
  }, 0);
}

export function estimateToolSchemaTokens(tools: Array<any> | undefined): number {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return estimateTextTokens(JSON.stringify(tools));
}

/**
 * Per-call tool-definition footprint: how many tools were sent and which ones
 * cost the most. Tool definitions were ~20% of all input tokens (p50 ~18k per
 * call) with no way to see which tools drove it. Recorded on every usage event
 * so `scripts/tool-schema-report.mjs` can rank tools across sessions.
 */
export function summarizeToolSchemaFootprint(tools: Array<any> | undefined, top = 12): { toolSchemaCount: number; toolSchemaTop: Array<[string, number]> } {
  if (!Array.isArray(tools) || tools.length === 0) return { toolSchemaCount: 0, toolSchemaTop: [] };
  const sized: Array<[string, number]> = [];
  for (const tool of tools) {
    const name = String(tool?.function?.name || tool?.name || 'unknown').slice(0, 80);
    sized.push([name, estimateTextTokens(JSON.stringify(tool))]);
  }
  sized.sort((a, b) => b[1] - a[1]);
  return { toolSchemaCount: tools.length, toolSchemaTop: sized.slice(0, Math.max(0, top)) };
}

export interface UsageCalibration {
  /** Multiplier to apply to a raw estimate to approximate real provider input tokens. */
  factor: number;
  /** Number of provider-reported samples the factor was derived from. */
  samples: number;
  source: 'calibrated' | 'default';
}

const CALIBRATION_MIN = 0.6;
const CALIBRATION_MAX = 2.5;
const CALIBRATION_WINDOW = 12;
const CALIBRATION_MIN_SAMPLES = 2;

/**
 * Anthropic reports `input_tokens` as the *uncached* remainder: cache reads and
 * cache writes are billed and counted separately and are NOT included in it.
 * OpenAI-compatible providers instead report the full prompt in
 * `prompt_tokens`/`input_tokens` and expose `cached_tokens` as a subset of it.
 *
 * Any code that wants "how big was the prompt we actually sent" must branch on
 * this, or an Anthropic turn looks like a ~1-2 token call once prefix caching
 * warms up.
 */
export function cacheUsageIsSeparateFromInput(provider: string): boolean {
  return String(provider || '').trim().toLowerCase().includes('anthropic');
}

/**
 * The real prompt size the provider processed for a single call, normalized
 * across providers. Use this for context-window/occupancy math instead of
 * reading `inputTokens` directly.
 *
 * When the provider is unknown we deliberately do NOT add cache tokens: for
 * OpenAI-style usage that would double-count a subset of the input.
 */
export function resolveProviderPromptTokens(event: {
  provider?: unknown;
  inputTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
} | null | undefined): number {
  if (!event || typeof event !== 'object') return 0;
  const inputTokens = normalizeCount(event.inputTokens);
  if (!cacheUsageIsSeparateFromInput(String(event.provider || ''))) return inputTokens;
  return inputTokens + normalizeCount(event.cacheReadTokens) + normalizeCount(event.cacheWriteTokens);
}

/**
 * Derive a clamped correction factor by comparing what the provider actually
 * counted as input (input + cache read/write) against what we estimated for the
 * same call. Self-corrects per provider+model so a fixed char/token divisor
 * never silently drifts the context budget. Falls back to 1.0 (no correction)
 * until enough provider-reported calls exist.
 *
 * NOTE: the denominator (estimatedProviderInputTokens) is produced by
 * estimateMessagesTokens + estimateToolSchemaTokens, so the factor is only
 * dimensionally correct when applied to estimates built the same way.
 */
export function getUsageCalibration(provider: string, model: string): UsageCalibration {
  try {
    const prov = String(provider || '').trim();
    const mdl = String(model || '').trim();
    ensureUsageReadCache();
    const recent = (_usageCalibrationEvents.get(usageCalibrationKey(prov, mdl)) || []).slice(-CALIBRATION_WINDOW);
    const ratios = recent
      .map((e) => {
        const realInput = resolveProviderPromptTokens(e);
        const estimate = Number(e.estimatedProviderInputTokens || 0);
        return estimate > 0 ? realInput / estimate : NaN;
      })
      .filter((r) => Number.isFinite(r) && r > 0)
      .sort((a, b) => a - b);
    if (ratios.length < CALIBRATION_MIN_SAMPLES) {
      return { factor: 1, samples: ratios.length, source: 'default' };
    }
    const median = ratios[Math.floor(ratios.length / 2)];
    const factor = Math.min(CALIBRATION_MAX, Math.max(CALIBRATION_MIN, median));
    return { factor, samples: ratios.length, source: 'calibrated' };
  } catch {
    return { factor: 1, samples: 0, source: 'default' };
  }
}

/**
 * Canonical input-token estimate for context-budget decisions: the raw
 * message+tool estimate, corrected by real provider usage. Returns both the raw
 * and calibrated figures plus the factor used, so callers can surface either.
 */
export function estimateCalibratedInputTokens(
  messages: ChatMessage[] | Array<any> | undefined,
  tools: Array<any> | undefined,
  provider: string,
  model: string,
): { raw: number; calibrated: number; factor: number; samples: number; source: 'calibrated' | 'default' } {
  const raw = estimateMessagesTokens(messages) + estimateToolSchemaTokens(tools);
  const calibration = getUsageCalibration(provider, model);
  return {
    raw,
    calibrated: Math.round(raw * calibration.factor),
    factor: calibration.factor,
    samples: calibration.samples,
    source: calibration.source,
  };
}

export function normalizeUsage(usage: ModelUsage | undefined, fallback: {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}): Required<ModelUsage> {
  const inputTokens = normalizeCount(usage?.inputTokens ?? fallback.inputTokens);
  const outputTokens = normalizeCount(usage?.outputTokens ?? fallback.outputTokens);
  const reasoningTokens = normalizeCount(usage?.reasoningTokens ?? fallback.reasoningTokens);
  const cacheReadTokens = normalizeCount(usage?.cacheReadTokens);
  const cacheWriteTokens = normalizeCount(usage?.cacheWriteTokens);
  const explicitTotal = normalizeCount(usage?.totalTokens);
  const totalTokens = explicitTotal || inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens: Math.min(cacheWriteTokens, normalizeCount(usage?.cacheWrite1hTokens)),
    totalTokens,
    source: usage?.source || 'estimated',
    requestedModel: usage?.requestedModel || '',
    actualModel: usage?.actualModel || '',
    fallbackFrom: usage?.fallbackFrom || '',
    fallbackReason: usage?.fallbackReason || '',
    accountId: usage?.accountId || '',
  };
}

export function appendModelUsageEvent(event: Omit<ModelUsageEvent, 'timestamp'> & { timestamp?: string }): void {
  try {
    const base: ModelUsageEvent = {
      timestamp: event.timestamp || new Date().toISOString(),
      traceId: event.traceId ? String(event.traceId).slice(0, 160) : undefined,
      provider: String(event.provider || 'unknown'),
      model: String(event.model || 'unknown'),
      requestedModel: event.requestedModel ? String(event.requestedModel) : undefined,
      actualModel: event.actualModel ? String(event.actualModel) : undefined,
      fallbackFrom: event.fallbackFrom ? String(event.fallbackFrom) : undefined,
      fallbackReason: event.fallbackReason ? String(event.fallbackReason) : undefined,
      accountId: event.accountId ? String(event.accountId) : undefined,
      callType: event.callType,
      sessionId: event.sessionId,
      agentId: event.agentId,
      taskId: event.taskId ? String(event.taskId) : undefined,
      runId: event.runId ? String(event.runId) : undefined,
      teamId: event.teamId ? String(event.teamId) : undefined,
      jobId: event.jobId ? String(event.jobId) : undefined,
      attempt: normalizeCount(event.attempt),
      promptManifestId: event.promptManifestId?.slice(0, 160),
      promptManifestHash: event.promptManifestHash?.slice(0, 128),
      promptManifestVersion: event.promptManifestVersion,
      runtimeRole: event.runtimeRole?.slice(0, 80),
      executionMode: event.executionMode?.slice(0, 80),
      phase: event.phase || 'unknown',
      inputTokens: normalizeCount(event.inputTokens),
      outputTokens: normalizeCount(event.outputTokens),
      reasoningTokens: normalizeCount(event.reasoningTokens),
      cacheReadTokens: normalizeCount(event.cacheReadTokens),
      cacheWriteTokens: normalizeCount(event.cacheWriteTokens),
      ...(event.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: Math.min(normalizeCount(event.cacheWriteTokens), normalizeCount(event.cacheWrite1hTokens)) } : {}),
      totalTokens: normalizeCount(event.totalTokens),
      source: event.source || 'estimated',
      durationMs: normalizeCount(event.durationMs),
      estimatedMessageInputTokens: normalizeCount(event.estimatedMessageInputTokens),
      estimatedSystemPromptTokens: normalizeCount(event.estimatedSystemPromptTokens),
      estimatedConversationTokens: normalizeCount(event.estimatedConversationTokens),
      estimatedToolSchemaTokens: normalizeCount(event.estimatedToolSchemaTokens),
      estimatedProviderInputTokens: normalizeCount(event.estimatedProviderInputTokens),
      ...(event.toolSchemaCount !== undefined ? { toolSchemaCount: normalizeCount(event.toolSchemaCount) } : {}),
      ...(Array.isArray(event.toolSchemaTop) && event.toolSchemaTop.length
        ? { toolSchemaTop: event.toolSchemaTop.slice(0, 12).map(([name, tokens]) => [String(name).slice(0, 80), normalizeCount(tokens) || 0] as [string, number]) }
        : {}),
    };
    const cost = estimateModelUsageCost(base);
    const full: ModelUsageEvent = {
      ...base,
      inputCostMicros: normalizeCostMicros((event as any).inputCostMicros ?? cost.inputCostMicros),
      outputCostMicros: normalizeCostMicros((event as any).outputCostMicros ?? cost.outputCostMicros),
      reasoningCostMicros: normalizeCostMicros((event as any).reasoningCostMicros ?? cost.reasoningCostMicros),
      cacheReadCostMicros: normalizeCostMicros((event as any).cacheReadCostMicros ?? cost.cacheReadCostMicros),
      cacheWriteCostMicros: normalizeCostMicros((event as any).cacheWriteCostMicros ?? cost.cacheWriteCostMicros),
      totalCostMicros: normalizeCostMicros((event as any).totalCostMicros ?? cost.totalCostMicros),
      pricingSource: String((event as any).pricingSource || cost.pricingSource || ''),
      pricingVersion: String((event as any).pricingVersion || cost.pricingVersion || ''),
    };
    if (full.totalTokens <= 0) return;
    // Phase 0 instrumentation: one concise, human-readable line per provider-reported
    // call so prompt-cache behavior is observable live. Only logged when the provider
    // actually returns usage (source === 'provider'); estimates are silent to avoid noise.
    if (full.source === 'provider') {
      // OpenAI-style usage already counts cached tokens inside inputTokens.
      const cacheableInput = cacheUsageIsSeparateFromInput(full.provider)
        ? full.inputTokens + full.cacheReadTokens
        : full.inputTokens;
      const hitRatio = cacheableInput > 0
        ? Math.round((full.cacheReadTokens / cacheableInput) * 100)
        : 0;
      console.log(
        `[cache] ${full.provider}/${full.model} `
        + `in=${full.inputTokens} cacheRead=${full.cacheReadTokens} `
        + `cacheWrite=${full.cacheWriteTokens} out=${full.outputTokens} `
        + `hit=${hitRatio}%`,
      );
    }
    const filePath = usageLogPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const line = JSON.stringify(full) + '\n';
    const priorSize = (() => {
      try { return fs.statSync(filePath).size; } catch { return 0; }
    })();
    fs.appendFileSync(filePath, line, 'utf-8');

    if (
      filePath === _usageReadCachePath
      && _usageReadCacheInitialized
      && _usageReadCacheSize === priorSize
      && !_usageReadCacheRemainder
    ) {
      indexUsageEvent(full);
      const st = fs.statSync(filePath);
      _usageReadCacheSize = st.size;
      _usageReadCacheMtimeMs = st.mtimeMs;
    }
  } catch {
    // Usage telemetry must never break a model call.
  }
}

let _usageReadCachePath = '';
let _usageReadCacheIdentity = '';
let _usageReadCacheMtimeMs = 0;
let _usageReadCacheSize = 0;
let _usageReadCacheEventCount = 0;
let _usageReadCacheRemainder = '';
let _usageReadCacheInitialized = false;
// The resident index exists only for bounded calibration state. Historical
// usage remains authoritative in model-usage.jsonl and is materialized only
// for explicit history queries instead of being mirrored in gateway heap.
const _usageCalibrationEvents = new Map<string, ModelUsageEvent[]>();


function usageCalibrationKey(provider: string, model: string): string {
  return `${String(provider || '').trim()}\u0000${String(model || '').trim()}`;
}

function isCalibrationEvent(event: ModelUsageEvent): boolean {
  return event.source === 'provider' && Number(event.estimatedProviderInputTokens || 0) > 0;
}

function indexUsageEvent(event: ModelUsageEvent): void {
  _usageReadCacheEventCount += 1;
  if (isCalibrationEvent(event)) {
    const key = usageCalibrationKey(event.provider, event.model);
    const events = _usageCalibrationEvents.get(key) || [];
    events.push(event);
    if (events.length > CALIBRATION_WINDOW) events.splice(0, events.length - CALIBRATION_WINDOW);
    _usageCalibrationEvents.set(key, events);
  }
}

function resetUsageReadCache(filePath = ''): void {
  _usageReadCachePath = filePath;
  _usageReadCacheIdentity = '';
  _usageReadCacheMtimeMs = 0;
  _usageReadCacheSize = 0;
  _usageReadCacheEventCount = 0;
  _usageReadCacheRemainder = '';
  _usageReadCacheInitialized = false;
  _usageCalibrationEvents.clear();
}

function parseUsageChunk(chunk: string, finalChunk: boolean): void {
  const combined = `${_usageReadCacheRemainder}${chunk}`;
  const lines = combined.split('\n');
  _usageReadCacheRemainder = finalChunk || combined.endsWith('\n') ? '' : (lines.pop() || '');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      indexUsageEvent(JSON.parse(line) as ModelUsageEvent);
    } catch {
      // Ignore malformed telemetry rows; usage reporting must remain best-effort.
    }
  }
  if (finalChunk && _usageReadCacheRemainder.trim()) {
    try {
      indexUsageEvent(JSON.parse(_usageReadCacheRemainder) as ModelUsageEvent);
    } catch {}
    _usageReadCacheRemainder = '';
  }
}

function readUsageTail(filePath: string, start: number, end: number): string {
  const length = Math.max(0, end - start);
  if (length <= 0) return '';
  const handle = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(handle, buffer, offset, length - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString('utf-8');
  } finally {
    fs.closeSync(handle);
  }
}

let _usageReadCacheHead = '';

/** Prefix fingerprint: catches a rewrite that regrows past the cached offset with the same inode. */
function headFingerprint(filePath: string, size: number): string {
  const length = Math.min(4096, size);
  if (!length) return '';
  return createHash('sha256').update(readUsageTail(filePath, 0, length)).digest('hex');
}

function ensureUsageReadCache(): void {
  const filePath = usageLogPath();
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
    resetUsageReadCache(filePath);
    _usageReadCacheInitialized = true;
    return;
  }

  const identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  if (!_usageReadCacheInitialized || filePath !== _usageReadCachePath || st.size < _usageReadCacheSize
    || _usageReadCacheIdentity !== identity || _usageReadCacheHead !== headFingerprint(filePath, st.size)
    || (st.size === _usageReadCacheSize && st.mtimeMs !== _usageReadCacheMtimeMs)) {
    resetUsageReadCache(filePath);
    // Calibration only needs its last twelve samples, never the entire ledger.
    const start = Math.max(0, st.size - 256 * 1024);
    let content = readUsageTail(filePath, start, st.size);
    if (start) content = content.slice(content.indexOf('\n') + 1);
    parseUsageChunk(content, false);
    _usageReadCacheSize = st.size;
    _usageReadCacheMtimeMs = st.mtimeMs;
    _usageReadCacheInitialized = true;
    _usageReadCacheIdentity = identity;
    _usageReadCacheHead = headFingerprint(filePath, st.size);
    return;
  }

  if (st.size > _usageReadCacheSize) {
    const start = Math.max(_usageReadCacheSize, st.size - 256 * 1024);
    let tail = readUsageTail(filePath, start, st.size);
    if (start !== _usageReadCacheSize) {
      _usageReadCacheRemainder = '';
      tail = tail.slice(tail.indexOf('\n') + 1);
    }
    parseUsageChunk(tail, false);
    _usageReadCacheSize = st.size;
    _usageReadCacheMtimeMs = st.mtimeMs;
    return;
  }

  _usageReadCacheMtimeMs = st.mtimeMs;
}


/**
 * Capture the current end of the append-only usage log without parsing its
 * history. This is used around a single model turn so post-turn accounting
 * can inspect only rows written by that turn.
 */
export function captureModelUsageLogCursor(): ModelUsageLogCursor {
  const filePath = usageLogPath();
  try {
    const stat = fs.statSync(filePath);
    return { filePath, byteOffset: stat.size, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` };
  } catch {
    return { filePath, byteOffset: 0 };
  }
}

/**
 * Read model-usage rows appended after a cursor. Normal operation is an
 * O(new-bytes) tail read. If the log was rotated or replaced while the turn
 * was running, fall back to a trace-scoped historical read so accounting does
 * not silently include unrelated old turns.
 */
export async function readModelUsageEventsSince(
  cursor: ModelUsageLogCursor,
  sessionId?: string,
  traceId?: string,
): Promise<ModelUsageEvent[]> {
  const filePath = usageLogPath();
  const fallback = async (): Promise<ModelUsageEvent[]> => {
    const historical = sessionId
      ? await readModelUsageEventsForSession(sessionId)
      : await readRecentModelUsageEvents(Date.now() - 35 * 86400000);
    const wantedTraceId = String(traceId || '').trim();
    return wantedTraceId
      ? historical.filter((event) => String(event.traceId || '').trim() === wantedTraceId)
      : historical;
  };
  const stat = await fs.promises.stat(filePath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return [];
  const replaced = !!cursor.identity && cursor.identity !== `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  if (replaced || cursor.filePath !== filePath || stat.size < cursor.byteOffset) return fallback();
  return readUsageRange(filePath, cursor.byteOffset, stat.size, sessionId);
}

/** A missing ledger is normal on a fresh install; all other read failures propagate. */
async function readUsageOrEmpty<T>(read: () => Promise<T>, empty: T): Promise<T> {
  try { return await read(); }
  catch (error: any) {
    if (error?.code === 'ENOENT') return empty;
    console.warn('[usage] Cannot read usage ledger:', error);
    throw error;
  }
}

/**
 * Visit every ledger row, oldest first, keeping none (prefer this over readModelUsageEvents for
 * aggregates). A missing ledger visits nothing; read failures reject, as readModelUsageEvents does.
 */
export async function scanModelUsageEvents(visit: (event: ModelUsageEvent) => void): Promise<void> {
  const file = usageLogPath();
  await readUsageOrEmpty(async () => {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) throw new Error('Usage ledger is not a regular file');
    await scanUsageRange(file, 0, stat.size, visit);
    return true;
  }, false);
}

export async function readModelUsageEvents(): Promise<ModelUsageEvent[]> {
  const file = usageLogPath();
  return readUsageOrEmpty(async () => {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) throw new Error('Usage ledger is not a regular file');
    return readUsageRange(file, 0, stat.size);
  }, []);
}

export async function readModelUsageEventsForSession(sessionId: string): Promise<ModelUsageEvent[]> {
  const wanted = String(sessionId || '').trim();
  return wanted ? readUsageOrEmpty(() => readIndexedSessionUsage(usageLogPath(), wanted), []) : [];
}

/** One session's rows after `cursor`; see readIndexedSessionUsageSince. */
export async function readModelUsageEventsForSessionSince(sessionId: string, cursor?: SessionUsageCursor): ReturnType<typeof readIndexedSessionUsageSince> {
  const wanted = String(sessionId || '').trim();
  const none = { events: [], cursor: { generation: Symbol('no-ledger'), end: 0 }, fromStart: true };
  return wanted ? readUsageOrEmpty(() => readIndexedSessionUsageSince(usageLogPath(), wanted, cursor), none) : none;
}

export async function readRecentModelUsageEvents(cutoff: number): Promise<ModelUsageEvent[]> {
  return readUsageOrEmpty(() => readRecentUsage(usageLogPath(), cutoff), []);
}

/** Tokens and calls for one provider/account over a recent window; `timestamp` is its newest row. */
export interface UsageWindowTotal {
  provider: string;
  accountId: string;
  totalTokens: number;
  /** Estimated cost at current list prices (usageRowCostMicros). */
  costMicros: number;
  calls: number;
  timestamp: string;
}

const WINDOW_TOTALS_TTL_MS = 15_000;
let _windowTotals: { key: string; settledAt: number; value: Promise<UsageWindowTotal[]> } | null = null;
/** A row can be appended with an earlier timestamp, so the scan looks back this far and filters inside. */
const WINDOW_SCAN_HORIZON_MS = 35 * 86400000;

/**
 * Token totals per provider/account for rows at or after `cutoff`.
 *
 * The usage card used to load every row of the last 35 days as full objects on
 * each poll (Nov 18 2026: 77,483 rows, 133 MB held per call), and each open
 * tab or phone polled on its own, so eight overlapping polls put over 1 GB on
 * the gateway heap. This sums while scanning and keeps no row. Overlapping
 * callers share one scan, and the result is reused for 15 seconds.
 *
 * Nov 28 2026: even the summing scan parsed ~66k rows (~180 MB of JSON, ~0.7 s
 * of CPU) on every usage refresh. The lifetime index now also keeps per-15-minute
 * sums, so an aligned cutoff (the month start always is) costs only the bytes
 * appended since the last read. Other cutoffs still use the scan below.
 */
export function readModelUsageTotalsSince(cutoff: number): Promise<UsageWindowTotal[]> {
  const file = usageLogPath();
  // Costs depend on config price overrides, so a pricing change misses this cache. One snapshot
  // keys the cache and prices every row of this read, so a mid-scan change cannot mix prices.
  const pricing = getPricingSnapshot();
  const key = `${file}\u0000${cutoff}\u0000${pricing.signature}`;
  const cached = _windowTotals;
  // A scan that is still running is always shared; the 15 seconds count from when it finished.
  if (cached && cached.key === key && (!cached.settledAt || Date.now() - cached.settledAt < WINDOW_TOTALS_TTL_MS)) return cached.value;
  const value = readUsageOrEmpty(async () => {
    const indexed = await readIndexedUsageTotalsSince(file, cutoff, Date.now(), pricing);
    if (indexed) return indexed;
    const totals = new Map<string, UsageWindowTotal>();
    await scanRecentUsage(file, Math.min(cutoff, Date.now() - WINDOW_SCAN_HORIZON_MS), (event) => {
      if (!(Date.parse(event.timestamp) >= cutoff)) return;
      const provider = String(event.provider || '');
      const accountId = String(event.accountId || '');
      const totalKey = `${provider}\u0000${accountId}`;
      let total = totals.get(totalKey);
      if (!total) {
        total = { provider, accountId, totalTokens: 0, costMicros: 0, calls: 0, timestamp: event.timestamp };
        totals.set(totalKey, total);
      }
      total.totalTokens += Number(event.totalTokens) || 0;
      total.costMicros += usageRowCostMicros(event, pricing);
      total.calls += 1;
    });
    return Array.from(totals.values());
  }, [] as UsageWindowTotal[]);
  const entry = { key, settledAt: 0, value };
  _windowTotals = entry;
  // A failed scan must not be served from cache for the next 15 seconds.
  value.then(() => { entry.settledAt = Date.now(); }, () => { if (_windowTotals === entry) _windowTotals = null; });
  return value;
}

/** All complete rows, including history older than the recent billing window. */
export async function readModelUsageLifetimeTotals(): Promise<UsageLifetimeTotal[]> {
  return readUsageOrEmpty(async () => Array.from((await ensureSessionUsageIndex(usageLogPath())).totals.values(), total => ({ ...total })), []);
}

export async function warmModelUsageIndex(): Promise<{ events: number; durationMs: number }> {
  const startedAt = Date.now();
  ensureUsageReadCache();
  return readUsageOrEmpty(async () => ({ events: (await ensureSessionUsageIndex(usageLogPath())).count, durationMs: Date.now() - startedAt }), { events: 0, durationMs: Date.now() - startedAt });
}

export function resetModelUsageIndexForTests(): void {
  _windowTotals = null;
  resetUsageReadCache();
  resetSessionUsageIndexes();
}