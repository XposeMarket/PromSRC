/**
 * Post-scroll settling for the browser scroll-and-collect tools.
 *
 * Old behavior: a fixed sleep after every scroll (1500ms v1, 1200ms v2).
 *
 * New behavior:
 *  - A positive caller `delay_ms` is an explicit fixed wait, honored exactly as
 *    before (no extra probing, single read).
 *  - Otherwise (adaptive) the wait is capped at the old default. After the scroll
 *    it waits only for scroll motion to stop (cheap scrollY/scrollHeight probe),
 *    then reads the page. The pass ends early ONLY if that read contains positive
 *    new eligible data (new text-row keys for v1, new structured-item keys for
 *    v2), and then only after the eligible row set is unchanged across one short
 *    poll (bounded by the same cap), so siblings that arrive a moment later in a
 *    virtualized viewport are collected before the next scroll. If it contains nothing new, it waits out the remaining legacy cap and
 *    reads again, so late batches, never-loading spinners and same-size
 *    in-place replacements get at least the time they got before.
 *  - Every probe is bounded by the remaining wall-clock budget; after a probe
 *    times out, no further probe is started for that session until it settles.
 *
 * Speedup therefore comes from passes that actually reveal new rows (growing
 * feeds, virtualized lists). Passes that reveal nothing (static page tail,
 * bottom, stalled loaders) still cost the legacy cap.
 */

export type ScrollPositionProbe = { y: number; h: number };

export type ScrollDelayPlan =
  | { mode: 'explicit'; delayMs: number }
  | { mode: 'adaptive'; capMs: number };

export type ScrollSettleReason = 'explicit' | 'new_rows' | 'cap_recheck';

export type ScrollSettleSummary = {
  reason: ScrollSettleReason;
  /** ms from scroll dispatch until the page read that was used. */
  waitedMs: number;
  /** true when the early read had nothing new and a second read was made after the cap. */
  rechecked: boolean;
  /** why the motion wait ended (adaptive only). */
  motion?: 'settled' | 'cap' | 'probe_unavailable';
  /** new_rows only: false when the row set was still changing when the budget ran out. */
  stabilized?: boolean;
};

export const SCROLL_MOTION_POLL_MS = 50;
export const SCROLL_MOTION_QUIET_MS = 150;
export const SCROLL_BASELINE_PROBE_TIMEOUT_MS = 300;
/** Row-set stabilization poll after new rows appear (bounded by the pass budget). */
export const SCROLL_ROWSET_STABLE_POLL_MS = 150;

function rowKeySet(keys: Iterable<string | null | undefined>): Set<string> {
  const set = new Set<string>();
  for (const key of keys) if (key) set.add(key);
  return set;
}

function sameRowKeySet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

/** Tiny page-side probe: two numbers, no DOM walk. ES5 so every driver serializes it identically. */
export const SCROLL_POSITION_PROBE_BODY = 'var de = document.documentElement, b = document.body; return { y: Number(window.scrollY || 0), h: Number((de && de.scrollHeight) || (b && b.scrollHeight) || 0) };';

/** Expression form for string-evaluating drivers (in-app run-js RPC). */
export const SCROLL_POSITION_PROBE_SCRIPT = `(function(){${SCROLL_POSITION_PROBE_BODY}})()`;

/** Function form for Playwright / Personal Chrome `page.evaluate(fn)`. */
export function scrollPositionProbeFunction(): () => ScrollPositionProbe {
  // eslint-disable-next-line no-new-func
  return new Function(SCROLL_POSITION_PROBE_BODY) as () => ScrollPositionProbe;
}

export function normalizeScrollPositionProbe(raw: any): ScrollPositionProbe | null {
  if (!raw || typeof raw !== 'object' || !Number.isFinite(Number(raw.y))) return null;
  return { y: Number(raw.y), h: Number.isFinite(Number(raw.h)) ? Number(raw.h) : 0 };
}

/**
 * Missing, zero, or non-numeric delay_ms -> adaptive, capped at the tool's old default.
 * A positive delay_ms is the caller's explicit wait, clamped to the tool's old bounds.
 */
export function resolveScrollDelayPlan(
  raw: unknown,
  bounds: { min: number; max: number; defaultCapMs: number },
): ScrollDelayPlan {
  const n = Number(raw);
  if (raw == null || raw === '' || !Number.isFinite(n) || n <= 0) return { mode: 'adaptive', capMs: bounds.defaultCapMs };
  return { mode: 'explicit', delayMs: Math.min(Math.max(n, bounds.min), bounds.max) };
}

const inFlightProbes = new Map<string, Promise<unknown>>();

/**
 * Run one probe bounded by `timeoutMs`. The timer is always cleared. If a previous
 * probe for the same key is still running (it timed out earlier), no new probe is
 * started, so a hung renderer never accumulates overlapping orphan probes.
 */
export async function boundedScrollProbe(
  key: string,
  probe: () => Promise<unknown>,
  timeoutMs: number,
): Promise<ScrollPositionProbe | null> {
  if (timeoutMs <= 0 || inFlightProbes.has(key)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const task = Promise.resolve().then(probe);
  inFlightProbes.set(key, task);
  task.then(() => { if (inFlightProbes.get(key) === task) inFlightProbes.delete(key); },
    () => { if (inFlightProbes.get(key) === task) inFlightProbes.delete(key); });
  try {
    const raw = await Promise.race([
      task.catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    return normalizeScrollPositionProbe(raw);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type Clock = { sleep: (ms: number) => Promise<void>; now: () => number };
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Wait until scroll motion has stopped: scrollY moved away from `baselineY` and
 * scrollY/scrollHeight stayed unchanged for `quietMs`. Without a baseline, or if
 * the page never moves (bottom, ignored wheel), it runs to `capMs`.
 */
export async function waitForScrollMotion(opts: {
  capMs: number;
  baselineY: number | null;
  probe: (timeoutMs: number) => Promise<ScrollPositionProbe | null>;
  quietMs?: number;
  pollMs?: number;
} & Partial<Clock>): Promise<{ waitedMs: number; reason: 'settled' | 'cap' | 'probe_unavailable' }> {
  const sleep = opts.sleep || defaultSleep;
  const now = opts.now || Date.now;
  const quietMs = opts.quietMs ?? SCROLL_MOTION_QUIET_MS;
  const pollMs = Math.max(10, opts.pollMs ?? SCROLL_MOTION_POLL_MS);
  const started = now();
  const remaining = () => opts.capMs - (now() - started);
  if (opts.baselineY == null) {
    if (remaining() > 0) await sleep(remaining());
    return { waitedMs: now() - started, reason: 'probe_unavailable' };
  }
  let lastSig = '';
  let lastChangeAt = -1;
  let moved = false;
  while (remaining() > 0) {
    await sleep(Math.min(pollMs, remaining()));
    if (remaining() <= 0) break;
    const p = await opts.probe(remaining());
    if (!p) {
      if (remaining() > 0) await sleep(remaining());
      return { waitedMs: now() - started, reason: 'probe_unavailable' };
    }
    if (p.y !== opts.baselineY) moved = true;
    const sig = `${p.y}|${p.h}`;
    if (sig !== lastSig) { lastSig = sig; lastChangeAt = now(); }
    if (moved && now() - lastChangeAt >= quietMs) return { waitedMs: now() - started, reason: 'settled' };
  }
  return { waitedMs: now() - started, reason: 'cap' };
}

/**
 * One collection pass after a scroll was dispatched. Returns the page state to merge.
 * Explicit plan: fixed wait, one read. Adaptive: motion wait, early read; keep it only
 * if it has new eligible data, otherwise wait out the cap and read again.
 * `read` must be side-effect free (merging happens in the caller) so the recheck can
 * never duplicate rows.
 */
export async function settleScrollPass<T>(opts: {
  plan: ScrollDelayPlan;
  read: () => Promise<T>;
  hasNewEligible: (state: T) => boolean;
  /** Eligible row keys of a read; enables row-set stabilization after new rows appear. */
  rowKeys?: (state: T) => Iterable<string | null | undefined>;
  mergeRows?: (previous: T, next: T) => T;
  stablePollMs?: number;
  motion: (capMs: number) => Promise<{ reason: 'settled' | 'cap' | 'probe_unavailable' }>;
} & Partial<Clock>): Promise<{ state: T; settle: ScrollSettleSummary }> {
  const sleep = opts.sleep || defaultSleep;
  const now = opts.now || Date.now;
  const started = now();
  if (opts.plan.mode === 'explicit') {
    await sleep(opts.plan.delayMs);
    return { state: await opts.read(), settle: { reason: 'explicit', waitedMs: now() - started, rechecked: false } };
  }
  const capMs = opts.plan.capMs;
  const motion = await opts.motion(capMs);
  const early = await opts.read();
  if (opts.hasNewEligible(early)) {
    // One new row is not "settled": in a virtualized feed its siblings can arrive a moment later and
    // would be unmounted by the next scroll. With `rowKeys`, keep re-reading on a short poll until the
    // eligible row set is unchanged across one poll, capped by the same legacy budget.
    let state: T = early;
    let stabilized = !opts.rowKeys;
    if (opts.rowKeys) {
      const pollMs = Math.max(10, opts.stablePollMs ?? SCROLL_ROWSET_STABLE_POLL_MS);
      let prevKeys = rowKeySet(opts.rowKeys(state));
      while (capMs - (now() - started) > 0) {
        await sleep(Math.min(pollMs, capMs - (now() - started)));
        const remaining = capMs - (now() - started);
        if (remaining <= 0) break;
        const timeout = Symbol();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const next = await Promise.race([opts.read(), new Promise<typeof timeout>((resolve) => {
          timer = setTimeout(() => resolve(timeout), remaining);
        })]).finally(() => clearTimeout(timer));
        if (next === timeout) break;
        const nextKeys = rowKeySet(opts.rowKeys(next));
        state = opts.mergeRows ? opts.mergeRows(state, next) : next;
        if (sameRowKeySet(prevKeys, nextKeys)) { stabilized = true; break; }
        prevKeys = nextKeys;
      }
    }
    return { state, settle: { reason: 'new_rows', waitedMs: now() - started, rechecked: false, motion: motion.reason, stabilized } };
  }
  const rest = capMs - (now() - started);
  if (rest > 0) await sleep(rest);
  return { state: await opts.read(), settle: { reason: 'cap_recheck', waitedMs: now() - started, rechecked: true, motion: motion.reason } };
}

export function formatScrollSettle(settle: ScrollSettleSummary | null | undefined): string {
  return settle ? `, settle=${settle.waitedMs}ms/${settle.reason}` : '';
}

/**
 * v1 "rows": unique chunks of the collected page text. Plain pages: each non-empty
 * line, keyed by its first 220 whitespace-normalized chars. X/Twitter: one chunk per
 * tweet, keyed by tweet id, else status link, else first 400 chars.
 */
export const SCROLL_TWEET_SEPARATOR = '\n---TWEET---\n';
export function splitScrollTextRows(pageText: string): { isStructuredTweets: boolean; rows: Array<{ chunk: string; key: string }> } {
  const text = String(pageText || '');
  const isStructuredTweets = text.includes(SCROLL_TWEET_SEPARATOR);
  const chunks = isStructuredTweets
    ? text.split(SCROLL_TWEET_SEPARATOR)
    : text.split('\n').map((line) => line.trim()).filter(Boolean);
  const rows: Array<{ chunk: string; key: string }> = [];
  for (const chunk of chunks) {
    const normalized = String(chunk || '').replace(/\s+/g, ' ').trim();
    if (!normalized) continue;
    const link = String(chunk).match(/^Link:\s*(.+)$/im)?.[1];
    const id = String(chunk).match(/^Tweet ID:\s*(\S+)/im)?.[1];
    const key = isStructuredTweets
      ? (id ? `tweet:${id}` : link ? `link:${link.trim()}` : normalized.slice(0, 400))
      : normalized.slice(0, 220);
    rows.push({ chunk, key });
  }
  return { isStructuredTweets, rows };
}

export function mergeScrollRows<T>(previous: T[], next: T[], key: (row: T) => string | null): T[] {
  const latest = new Map<string, T>();
  const earlier = new Map<string, T>();
  for (const row of next) { const k = key(row); if (k) latest.set(k, row); }
  for (const row of previous) { const k = key(row); if (k && !latest.has(k)) earlier.set(k, row); }
  return [...earlier.values(), ...latest.values()];
}

export function mergeScrollText(previous: string, next: string): string {
  const a = splitScrollTextRows(previous), b = splitScrollTextRows(next);
  return mergeScrollRows(a.rows, b.rows, row => row.key).map(row => row.chunk)
    .join(a.isStructuredTweets || b.isStructuredTweets ? SCROLL_TWEET_SEPARATOR : '\n');
}

export function hasNewScrollTextRows(pageText: string, seen: Set<string>): boolean {
  return splitScrollTextRows(pageText).rows.some((row) => !seen.has(row.key));
}

/** v2 "rows": structured items with at least one non-empty field, keyed by dedupe_key value or item content. */
export function structuredScrollItemKey(
  entry: { item?: Record<string, any>; meta?: { dedupeSource?: string } } | null | undefined,
  dedupeKey: string | undefined,
  hash: (value: string) => string,
): string | null {
  const item = entry?.item || {};
  if (!Object.values(item).some((value) => value != null && String(value).trim() !== '')) return null;
  const dedupeValue = dedupeKey ? item[dedupeKey] : null;
  const source = dedupeValue != null && String(dedupeValue).trim() !== ''
    ? `${dedupeKey}:${String(dedupeValue).trim().slice(0, 500)}`
    : entry?.meta?.dedupeSource || JSON.stringify(item);
  return hash(String(source || '').slice(0, 1200));
}

export function structuredScrollRows(dedupeKey: string | undefined, hash: (value: string) => string, seen: Set<string>) {
  const key = (entry: Parameters<typeof structuredScrollItemKey>[0]) => structuredScrollItemKey(entry, dedupeKey, hash);
  type Read = { extracted: any[] };
  return {
    hasNewEligible: (state: Read) => state.extracted.some(entry => { const k = key(entry); return !!k && !seen.has(k); }),
    rowKeys: (state: Read) => state.extracted.map(key),
    mergeRows: <T extends Read>(previous: T, next: T): T => ({ ...next, extracted: mergeScrollRows(previous.extracted, next.extracted, key) }),
  };
}
