import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { ModelUsageEvent } from './model-usage';
import { getPricingSnapshot, usageRowCostMicros, type ModelPricingSnapshot } from './model-pricing';

const CHUNK = 64 * 1024;
/** Bytes hashed at each end of the indexed prefix; detects a rewrite even when ino/birthtime are reused. */
const HEAD_BYTES = 4096;
export interface UsageLifetimeTotal {
  provider: string;
  accountId: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  totalCostMicros: number;
}
const counters = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const;
/**
 * Recent token sums are kept per 15-minute slot of each row's own timestamp. Every
 * real UTC offset is a multiple of 15 minutes, so any local midnight (the usage
 * month start) is a slot boundary and a window sum is exact without re-reading rows.
 */
export const USAGE_SLOT_MS = 15 * 60_000;
/** Slots older than this are dropped; an older window falls back to a ledger scan. */
export const USAGE_SLOT_RETENTION_MS = 62 * 86_400_000;
interface SlotTotal { provider: string; accountId: string; totalTokens: number; costMicros: number; calls: number; newestMs: number; newest: string }
/** `costMicros` is at current list prices (usageRowCostMicros). */
export interface IndexedWindowTotal { provider: string; accountId: string; totalTokens: number; costMicros: number; calls: number; timestamp: string }
const slotFloorFor = (now: number) => Math.floor((now - USAGE_SLOT_RETENTION_MS) / USAGE_SLOT_MS) * USAGE_SLOT_MS;
interface Index {
  totals: Map<string, UsageLifetimeTotal>;
  slots: Map<number, Map<string, SlotTotal>>;
  slotFloor: number;
  identity: string;
  /** `hash` covers the start and the end of the first `length` bytes. */
  prefix: { length: number; hash: string };
  offset: number;
  size: number;
  mtime: number;
  sessions: Map<string, number[]>;
  count: number;
  /** Signature of the one pricing snapshot every summed cost was computed under. */
  pricing: string;
  /** Changes when the index is rebuilt, which makes older byte offsets meaningless. */
  generation: symbol;
}
/** How far a caller has read one session's rows. */
export interface SessionUsageCursor { generation: symbol; end: number }
const indexes = new Map<string, Index>();
const pending = new Map<string, Promise<Index>>();
function identity(st: fs.Stats): string { return `${st.dev}:${st.ino}:${st.birthtimeMs}`; }
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Hash of both ends of the first `length` bytes; a mismatch means the indexed prefix was rewritten.
 * The end matters too: a rewrite can keep the first rows and still grow the file.
 */
async function prefixHash(handle: fs.promises.FileHandle, length: number): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(HEAD_BYTES, length));
  for (const position of [0, length - buffer.length]) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    hash.update(buffer.subarray(0, bytesRead));
  }
  return hash.digest('hex');
}

/** Compact byte ranges only: never retain historical event payloads in the gateway heap. */
async function updateIndex(file: string, snapshot: ModelPricingSnapshot): Promise<Index> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const st = await handle.stat();
    let index = indexes.get(file);
    const hashNow = index ? await prefixHash(handle, index.prefix.length) : '';
    // Indexed costs depend on config price overrides: adding or removing one rebuilds the sums.
    // One snapshot prices every chunk of this scan, so a mid-scan config change cannot mix prices.
    const pricing = snapshot.signature;
    if (!index || index.identity !== identity(st) || st.size < index.offset || st.size < index.size
      || hashNow !== index.prefix.hash || (st.size === index.size && st.mtimeMs !== index.mtime) || index.pricing !== pricing) {
      index = { identity: identity(st), prefix: { length: 0, hash: '' }, offset: 0, size: 0, mtime: 0, sessions: new Map(), totals: new Map(), slots: new Map(), slotFloor: slotFloorFor(Date.now()), count: 0, pricing, generation: Symbol('usage-index') };
      indexes.set(file, index);
    }
    let position = index.offset;
    let remainder = Buffer.alloc(0);
    while (position < st.size) {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, st.size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      const start = position - remainder.length;
      const data = remainder.length ? Buffer.concat([remainder, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let rowStart = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, rowStart)) {
        try {
          const event = JSON.parse(data.subarray(rowStart, end).toString('utf8')) as ModelUsageEvent;
          const session = String(event.sessionId || '').trim();
          const ranges = index.sessions.get(session) || [];
          const offset = start + rowStart;
          const length = end + 1 - rowStart;
          if (ranges.length && ranges[ranges.length - 2] + ranges[ranges.length - 1] === offset) ranges[ranges.length - 1] += length;
          else ranges.push(offset, length);
          index.sessions.set(session, ranges);
          const provider = String(event.provider || '');
          const accountId = String(event.accountId || '');
          const key = JSON.stringify([provider, accountId]);
          let total = index.totals.get(key);
          if (!total) {
            total = { provider, accountId, calls: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, totalCostMicros: 0 };
            index.totals.set(key, total);
          }
          total.calls++;
          for (const counter of counters) total[counter] += Number(event[counter]) || 0;
          const costMicros = usageRowCostMicros(event, snapshot);
          total.totalCostMicros += costMicros;
          const at = Date.parse(event.timestamp);
          if (at >= index.slotFloor) {
            const slotStart = at - (((at % USAGE_SLOT_MS) + USAGE_SLOT_MS) % USAGE_SLOT_MS);
            let slot = index.slots.get(slotStart);
            if (!slot) { slot = new Map(); index.slots.set(slotStart, slot); }
            let sum = slot.get(key);
            if (!sum) { sum = { provider, accountId, totalTokens: 0, costMicros: 0, calls: 0, newestMs: at, newest: event.timestamp }; slot.set(key, sum); }
            sum.totalTokens += Number(event.totalTokens) || 0;
            sum.costMicros += costMicros;
            sum.calls++;
            if (at > sum.newestMs) { sum.newestMs = at; sum.newest = event.timestamp; }
          }
          index.count++;
        } catch { /* Malformed telemetry is skipped, but its byte offset is consumed. */ }
        rowStart = end + 1;
        index.offset = start + rowStart;
      }
      remainder = Buffer.from(data.subarray(rowStart));
      position += bytesRead;
      await yieldLoop();
    }
    index.size = st.size;
    index.mtime = st.mtimeMs;
    index.prefix = { length: index.offset, hash: await prefixHash(handle, index.offset) };
    return index;
  } finally { await handle.close(); }
}

/**
 * Run `start` one at a time per key. Callers that arrive during a run share the next one, so a
 * burst costs two runs instead of one each, and nobody gets data older than their own call.
 */
export async function shareNextRun<T>(runs: Map<string, Promise<T>>, key: string, start: () => Promise<T>): Promise<T> {
  const current = runs.get(key);
  if (current) await current.catch(() => {});
  const next = runs.get(key);
  if (next && next !== current) return next;
  const run = start();
  runs.set(key, run);
  try { return await run; }
  finally { if (runs.get(key) === run) runs.delete(key); }
}

/** `snapshot` lets a caller price the index with the snapshot it already keyed a cache on. */
export async function ensureSessionUsageIndex(file: string, snapshot: ModelPricingSnapshot = getPricingSnapshot()): Promise<Index> {
  for (;;) {
    const index = await shareNextRun(pending, file, () => updateIndex(file, snapshot).catch((error) => {
      indexes.delete(file);
      throw error;
    }));
    // The shared run may have used another caller's prices.
    if (index.pricing === snapshot.signature) return index;
  }
}

/**
 * Token totals per provider/account for rows timestamped at or after `cutoff`, from the
 * incremental index (only bytes appended since the last read are parsed). Returns null when
 * the index cannot answer exactly: an unaligned cutoff or one older than the slot retention.
 */
export async function readIndexedUsageTotalsSince(file: string, cutoff: number, now = Date.now(), snapshot?: ModelPricingSnapshot): Promise<IndexedWindowTotal[] | null> {
  if (!Number.isFinite(cutoff) || cutoff % USAGE_SLOT_MS !== 0) return null;
  const index = await ensureSessionUsageIndex(file, snapshot);
  const floor = slotFloorFor(now);
  if (floor > index.slotFloor) {
    for (const start of index.slots.keys()) if (start < floor) index.slots.delete(start);
    index.slotFloor = floor;
  }
  if (cutoff < index.slotFloor) return null;
  const totals = new Map<string, SlotTotal>();
  for (const [start, slot] of index.slots) {
    if (start < cutoff) continue;
    for (const [key, sum] of slot) {
      const total = totals.get(key);
      if (!total) { totals.set(key, { ...sum }); continue; }
      total.totalTokens += sum.totalTokens;
      total.costMicros += sum.costMicros;
      total.calls += sum.calls;
      if (sum.newestMs > total.newestMs) { total.newestMs = sum.newestMs; total.newest = sum.newest; }
    }
  }
  return Array.from(totals.values(), (t) => ({ provider: t.provider, accountId: t.accountId, totalTokens: t.totalTokens, costMicros: t.costMicros, calls: t.calls, timestamp: t.newest }));
}

export async function readIndexedSessionUsage(file: string, session: string): Promise<ModelUsageEvent[]> {
  return (await readIndexedSessionUsageSince(file, session)).events;
}

/**
 * One session's rows after `cursor`, or all of them (`fromStart`) without a cursor or when the
 * ledger was replaced since. Lets a poller keep running totals instead of re-reading every row.
 */
export async function readIndexedSessionUsageSince(file: string, session: string, cursor?: SessionUsageCursor, attempt = 0): Promise<{ events: ModelUsageEvent[]; cursor: SessionUsageCursor; fromStart: boolean }> {
  const index = await ensureSessionUsageIndex(file);
  // Another reader may extend the index while this one waits on the disk.
  const { prefix } = index;
  const fromStart = cursor?.generation !== index.generation;
  const readTo = fromStart ? 0 : cursor!.end;
  const ranges = (index.sessions.get(session) || []).slice();
  const next = { generation: index.generation, end: ranges.length ? ranges[ranges.length - 2] + ranges[ranges.length - 1] : 0 };
  if (!fromStart && next.end <= readTo) return { events: [], cursor: next, fromStart };
  const handle = await fs.promises.open(file, 'r');
  try {
    // A rename or in-place rewrite between indexing and opening must never apply old offsets to new bytes.
    const current = await handle.stat();
    if (identity(current) !== index.identity || current.size < index.size
      || await prefixHash(handle, prefix.length) !== prefix.hash) {
      await handle.close();
      if (attempt >= 2) throw new Error('Usage ledger repeatedly replaced during session read');
      return readIndexedSessionUsageSince(file, session, cursor, attempt + 1);
    }
    const result: ModelUsageEvent[] = [];
    for (let i = 0; i < ranges.length; i += 2) {
      const end = ranges[i] + ranges[i + 1];
      let position = Math.max(ranges[i], readTo);
      let remainder = '';
      const decoder = new TextDecoder();
      while (position < end) {
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK, end - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        const lines = (remainder + decoder.decode(buffer.subarray(0, bytesRead), { stream: true })).split('\n');
        remainder = lines.pop() || '';
        for (const line of lines) { try { result.push(JSON.parse(line)); } catch {} }
        position += bytesRead;
        await yieldLoop();
      }
    }
    return { events: result, cursor: next, fromStart };
  } finally { await handle.close(); }
}

/**
 * Visit every row at or after `cutoff`, newest first, without keeping any of them.
 * Reverse reader assumes ledger timestamps are appended chronologically; not a hard byte bound.
 */
export async function scanRecentUsage(file: string, cutoff: number, visit: (event: ModelUsageEvent) => void): Promise<void> {
  const handle = await fs.promises.open(file, 'r');
  try {
    let position = (await handle.stat()).size;
    let remainder = Buffer.alloc(0);
    let trailing = true;
    while (position > 0) {
      const start = Math.max(0, position - CHUNK);
      const buffer = Buffer.allocUnsafe(position - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const data = Buffer.concat([buffer.subarray(0, bytesRead), remainder]);
      const first = start ? data.indexOf(10) : -1;
      const complete = start && first < 0 ? Buffer.alloc(0) : data.subarray(first + 1);
      const lines = complete.toString('utf8').split('\n');
      // The last newline ends a row even if there are zero bytes after it in this chunk.
      if (trailing && (first >= 0 || start === 0)) { lines.pop(); trailing = false; }
      let older = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const event = JSON.parse(lines[i]) as ModelUsageEvent;
          const time = Date.parse(event.timestamp);
          if (time >= cutoff) visit(event);
          else if (Number.isFinite(time)) older = true;
        } catch {}
      }
      if (older) break;
      remainder = first < 0 ? data : Buffer.from(data.subarray(0, first));
      position = start;
      await yieldLoop();
    }
  } finally { await handle.close(); }
}

/** Every row at or after `cutoff`, oldest first. Holds each row in memory: prefer scanRecentUsage for sums. */
export async function readRecentUsage(file: string, cutoff: number): Promise<ModelUsageEvent[]> {
  const result: ModelUsageEvent[] = [];
  await scanRecentUsage(file, cutoff, (event) => { result.push(event); });
  return result.reverse();
}

export function resetSessionUsageIndexes(): void { indexes.clear(); }

/**
 * Visit every complete row in [start, end), oldest first, without keeping any: one chunk is parsed
 * per event-loop turn. Hub aggregates stream through this (materializing the ~220k-row ledger cost
 * ~250 MB and seconds of GC per visit).
 */
export async function scanUsageRange(file: string, start: number, end: number, visit: (event: ModelUsageEvent) => void): Promise<void> {
  const handle = await fs.promises.open(file, 'r');
  try {
    let position = start;
    let remainder = '';
    const decoder = new TextDecoder();
    while (position < end) {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, end - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      const lines = (remainder + decoder.decode(buffer.subarray(0, bytesRead), { stream: true })).split('\n');
      remainder = lines.pop() || '';
      for (const line of lines) {
        let event: ModelUsageEvent;
        try { event = JSON.parse(line) as ModelUsageEvent; } catch { continue; }
        visit(event);
      }
      position += bytesRead;
      await yieldLoop();
    }
  } finally { await handle.close(); }
}

export async function readUsageRange(file: string, start: number, end: number, session = ''): Promise<ModelUsageEvent[]> {
  const events: ModelUsageEvent[] = [];
  await scanUsageRange(file, start, end, (event) => {
    if (!session || String(event.sessionId || '').trim() === session) events.push(event);
  });
  return events;
}
