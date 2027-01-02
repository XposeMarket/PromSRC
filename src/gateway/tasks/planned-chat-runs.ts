import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { getConfig } from '../../config/config';
import { listLiveRuntimes } from '../live-runtime-registry';
import { broadcastWS } from '../comms/broadcaster';
import { isLiveProcessWait, LIVE_WAIT_PROGRESS_MS } from '../process/bounded-wait';

export type PlannedRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'paused';
export interface PlannedRunItem { text: string; status: string; startedAt?: number; completedAt?: number }
export interface PlannedRunActivity { t: number; kind: 'tool' | 'result' | 'error'; name: string; detail?: string }
export interface PlannedBackgroundAgent {
  id: string;
  /** Chat that spawned the agent; "Open chat" goes here. */
  chatSessionId?: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
}
export interface PlannedChatRun {
  id: string;
  sourceKind: 'planned_chat';
  runtimeId: string;
  ownerPid: number;
  sessionId: string;
  title: string;
  status: PlannedRunStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  resumedFromRuntimeId?: string;
  /** User message that started the turn. Set once; optional for old records. */
  originPrompt?: string;
  /** Bounded recent tool activity ring. Optional for old records. */
  activity?: PlannedRunActivity[];
  steerReceipts?: { key: string; hash: string; accepted: boolean }[];
  /** Set when a background agent owns the plan. sessionId is then the agent's own session. */
  backgroundAgent?: PlannedBackgroundAgent;
  /** Why a background agent's run failed. */
  attentionMessage?: string;
  runtimeProgress: { source: 'declared'; activeIndex: number; updatedAt: number; items: PlannedRunItem[] };
}
type PlannedCarry = Pick<PlannedChatRun, 'originPrompt' | 'activity' | 'backgroundAgent'> & { items?: PlannedRunItem[] };
export const PLANNED_ACTIVITY_MAX = 40;
export const PLANNED_ORIGIN_PROMPT_MAX = 4000;
const ACTIVE_ITEM = new Set(['in_progress', 'running']);
const TERMINAL_ITEM = new Set(['completed', 'done', 'skipped', 'failed']);

/** Derive per-item timing from status transitions, preserving prior timestamps. */
export function applyPlannedItemTiming(items: { text: string; status: string }[], prior: PlannedRunItem[] | undefined, now: number): PlannedRunItem[] {
  return items.map((item, index) => {
    const before = prior?.[index] && prior[index].text === item.text ? prior[index] : undefined;
    const out: PlannedRunItem = { text: item.text, status: item.status };
    let startedAt = before?.startedAt;
    let completedAt = before?.completedAt;
    if (ACTIVE_ITEM.has(item.status)) { if (!startedAt) startedAt = now; completedAt = undefined; }
    else if (TERMINAL_ITEM.has(item.status)) { if (!completedAt) completedAt = now; if (!startedAt && before && ACTIVE_ITEM.has(before.status)) startedAt = now; }
    else completedAt = undefined;
    if (startedAt) out.startedAt = startedAt;
    if (completedAt) out.completedAt = completedAt;
    return out;
  });
}

function compactDetail(value: any): string {
  if (value == null) return '';
  let text = '';
  if (typeof value === 'string') text = value;
  else { try { text = JSON.stringify(value); } catch { text = String(value); } }
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Map a chat SSE event to a compact activity entry (tool_call / tool_result only). */
export function plannedActivityFromSse(event: string, data: any, now = Date.now()): PlannedRunActivity | undefined {
  if (event !== 'tool_call' && event !== 'tool_result') return undefined;
  const name = String(data?.action || data?.tool || data?.name || data?.toolName || '').trim().slice(0, 80);
  if (!name) return undefined;
  if (event === 'tool_call') return { t: now, kind: 'tool', name, detail: compactDetail(data?.args ?? data?.input) || undefined };
  const isError = data?.error === true || data?.isError === true || data?.success === false;
  return { t: now, kind: isError ? 'error' : 'result', name, detail: compactDetail(data?.result ?? data?.output ?? data?.error) || undefined };
}

type PendingRequest = { sessionId?: string; createdAt?: number | string };
function processAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error: any) { return error?.code === 'EPERM'; }
}

/** Passive read model. Each runtime's original process owns exactly one atomic file.
 * A draining gateway cannot overwrite another process's records or cached outcomes. */
/** Terminal planned runs kept on disk; older ones are pruned on write. */
const PLANNED_RUN_HISTORY_LIMIT = 500;
const CHECKPOINT_WAIT_MS = 5_000;
export const CHECKPOINT_STILL_SAVING = 'The plan is still saving; try again in a moment.';
const ROWS_CACHE_MAX_AGE_MS = 10_000;

export class PlannedChatRunStore {
  constructor(private directory: string, private ownerPid = process.pid, private alive = processAlive) {}
  private filename(id: string) { return path.join(this.directory, `${createHash('sha256').update(id).digest('hex')}.json`); }
  // ── Sync read model (get/list only; never called from the chat/SSE hot path) ──
  private read(id: string): PlannedChatRun | undefined {
    try {
      const row = JSON.parse(fs.readFileSync(this.filename(id), 'utf8'));
      if (row?.runtimeId === id && row.sourceKind === 'planned_chat' && row.sessionId && Array.isArray(row.runtimeProgress?.items)) return row;
    } catch { /* Missing/torn records cannot affect original chat execution. */ }
  }
  // Parsed rows are reused while nothing changed. Every write is tmp+rename and every prune an
  // unlink, so any change by any process moves the directory mtime; this process's own writes
  // also bump `generation`. ROWS_CACHE_MAX_AGE_MS bounds staleness on filesystems with coarse
  // directory timestamps. Reading all ~240 files cost ~140 ms per Tasks poll before this.
  private rowsCache: { generation: number; dirMtimeMs: number; at: number; rows: PlannedChatRun[] } | undefined;
  // When the cache does expire, files whose mtime/size/inode did not move keep their parsed row:
  // a stat is ~10x cheaper than a read+parse on Windows (357 records: ~29 ms vs ~270 ms).
  private fileRows = new Map<string, { mtimeMs: number; size: number; ino: number; row: PlannedChatRun | null }>();
  private generation = 0;
  private invalidateRows() { this.generation += 1; }
  private rows(): PlannedChatRun[] {
    let dirMtimeMs: number;
    try { dirMtimeMs = fs.statSync(this.directory).mtimeMs; }
    catch (error: any) { if (error?.code === 'ENOENT') return []; throw error; }
    const cached = this.rowsCache;
    if (cached && cached.generation === this.generation && cached.dirMtimeMs === dirMtimeMs && Date.now() - cached.at < ROWS_CACHE_MAX_AGE_MS) {
      return cached.rows.slice();
    }
    const generation = this.generation;
    let rows: PlannedChatRun[];
    try {
      const next = new Map<string, { mtimeMs: number; size: number; ino: number; row: PlannedChatRun | null }>();
      rows = fs.readdirSync(this.directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).flatMap(name => {
        try {
          const file = path.join(this.directory, name);
          const st = fs.statSync(file);
          const known = this.fileRows.get(name);
          if (known && known.mtimeMs === st.mtimeMs && known.size === st.size && known.ino === st.ino) {
            next.set(name, known);
            return known.row ? [known.row] : [];
          }
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          const row = parsed?.sourceKind === 'planned_chat' && parsed.runtimeId && parsed.sessionId && Array.isArray(parsed.runtimeProgress?.items) ? parsed as PlannedChatRun : null;
          next.set(name, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, row });
          return row ? [row] : [];
        } catch { return []; }
      });
      this.fileRows = next;
    } catch (error: any) { if (error?.code === 'ENOENT') return []; throw error; }
    this.rowsCache = { generation, dirMtimeMs, at: Date.now(), rows };
    return rows.slice();
  }
  // ── Async persistence. One promise chain per runtimeId serializes every read-merge-write for that run,
  // so queued activity can never overwrite newer progress/finish state.
  private chains = new Map<string, Promise<void>>();
  private known = new Set<string>();
  // Keep the session association until the last queued write lands, even after
  // finish() has removed the live owner and stopped accepting activity.
  private writerSessions = new Map<string, string>();
  sessionForRun(id: string) { return this.writerSessions.get(id) ?? this.get(id)?.sessionId; }
  async waitForWrites(sessionId: string | undefined, runtimeId?: string) {
    const pending: Promise<void>[] = [];
    for (const [id, chain] of this.chains) {
      if (runtimeId !== undefined ? id === runtimeId : this.writerSessions.get(id) === sessionId) pending.push(chain);
    }
    // Snapshot only: never subscribe to future work or wait inside a writer.
    if (!pending.length) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([Promise.all(pending).then(() => true), new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), CHECKPOINT_WAIT_MS);
      })]);
    } finally { clearTimeout(timer); }
  }
  /** Bounded finish intent (last 200): late progress/resume/activity for these runs is a no-op even with no record. */
  private finished = new Set<string>();
  private pending = new Map<string, PlannedRunActivity[]>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastActivityWrite = new Map<string, number>();
  private activityFlushMs = 1500;
  setActivityFlushMs(ms: number) { this.activityFlushMs = Math.max(0, ms); }
  private enqueue(runtimeId: string, job: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(runtimeId) || Promise.resolve();
    const next: Promise<void> = prev.then(job).catch(error => { console.warn('[planned-chat] Could not persist run:', error); });
    this.chains.set(runtimeId, next);
    void next.then(() => {
      if (this.chains.get(runtimeId) !== next) return;
      this.chains.delete(runtimeId);
      if (!this.known.has(runtimeId)) this.writerSessions.delete(runtimeId);
    });
    return next;
  }
  private async readAsync(id: string): Promise<PlannedChatRun | undefined> {
    try {
      const row = JSON.parse(await fsp.readFile(this.filename(id), 'utf8'));
      if (row?.runtimeId === id && row.sourceKind === 'planned_chat' && row.sessionId && Array.isArray(row.runtimeProgress?.items)) return row;
    } catch { /* Missing/torn records cannot affect original chat execution. */ }
    return undefined;
  }
  private async writeAsync(row: PlannedChatRun) {
    await fsp.mkdir(this.directory, { recursive: true });
    const target = this.filename(row.runtimeId);
    const tmp = `${target}.${this.ownerPid}.${randomUUID()}.tmp`;
    try { await fsp.writeFile(tmp, JSON.stringify(row)); await fsp.rename(tmp, target); }
    finally { try { await fsp.unlink(tmp); } catch {} this.invalidateRows(); }
    // A live progress/activity write cannot grow terminal history. Once above
    // the cap, scanning every ~1.5s per run costs hundreds of reads per tick.
    // Sweep on finish, plus occasionally on writes to catch abandoned owners.
    const now = Date.now();
    if (row.status !== 'running' || now >= this.nextOwnerSweep) {
      this.nextOwnerSweep = now + 60_000;
      // The record is saved. Never hold its chain for the sweep: that reads every
      // record, and a chat resuming after a restart waits for this chain.
      this.startSweep();
    }
  }
  private nextOwnerSweep = 0;
  private sweep: Promise<void> | undefined;
  private sweepAgain = false;
  /** One sweep at a time. A run that ends during one may have been read as running, so it gets another. */
  private startSweep() {
    if (this.sweep) { this.sweepAgain = true; return; }
    this.sweep = this.pruneAsync().catch(error => { console.warn('[planned-chat] Could not prune runs:', error); }).finally(() => {
      this.sweep = undefined;
      if (this.sweepAgain) { this.sweepAgain = false; this.startSweep(); }
    });
  }
  private async pruneAsync() {
    let names: string[];
    try { names = (await fsp.readdir(this.directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)); } catch { return; }
    // Nothing can exceed the retained history yet; skip re-reading every record on every write.
    if (names.length <= PLANNED_RUN_HISTORY_LIMIT) return;
    const rows: PlannedChatRun[] = [];
    for (const name of names) {
      try {
        const row = JSON.parse(await fsp.readFile(path.join(this.directory, name), 'utf8'));
        if (row?.sourceKind === 'planned_chat' && row.runtimeId) rows.push(row);
      } catch { /* skip torn */ }
    }
    const terminal = rows.filter(r => r.status !== 'running' || !this.alive(r.ownerPid)).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const old of terminal.slice(PLANNED_RUN_HISTORY_LIMIT)) {
      const latest = await this.readAsync(old.runtimeId);
      if (latest && (latest.status !== 'running' || !this.alive(latest.ownerPid))) {
        try { await fsp.unlink(this.filename(old.runtimeId)); } catch {}
        this.invalidateRows();
      }
    }
  }
  private takePendingActivity(runtimeId: string) {
    const entries = this.pending.get(runtimeId) || [];
    this.pending.delete(runtimeId);
    const timer = this.timers.get(runtimeId);
    if (timer) { clearTimeout(timer); this.timers.delete(runtimeId); }
    return entries;
  }
  private markFinished(runtimeId: string) {
    this.finished.add(runtimeId);
    if (this.finished.size > 200) this.finished.delete(this.finished.values().next().value as string);
  }
  private normalizeProgress(payload: any): { text: string; status: string }[] | undefined {
    if (payload?.source !== 'declared' || !Array.isArray(payload.items) || payload.items.length < 2 || payload.items.length > 8) return undefined;
    const items = payload.items.map((item: any) => ({ text: String(item?.text || '').trim().slice(0, 500), status: ['pending', 'in_progress', 'completed', 'done', 'skipped', 'failed'].includes(item?.status) ? item.status : 'pending' }));
    return items.some((item: any) => !item.text) ? undefined : items;
  }
  progress(runtimeId: string, sessionId: string, payload: any, fallbackTitle: string, resumedFromRuntimeId?: string, originPrompt?: string, carry?: PlannedCarry): Promise<void> {
    // Late calls for a finished run are rejected synchronously; calls queued before finish still land.
    if (this.finished.has(runtimeId)) return Promise.resolve();
    const items = this.normalizeProgress(payload);
    if (!items) return Promise.resolve();
    this.writerSessions.set(runtimeId, sessionId);
    return this.enqueue(runtimeId, () => this.writeProgress(runtimeId, sessionId, payload, items, fallbackTitle, resumedFromRuntimeId, originPrompt, carry));
  }
  /** Read-merge-write for one progress update. Must run inside runtimeId's chain; never enqueues itself. */
  private async writeProgress(runtimeId: string, sessionId: string, payload: any, items: { text: string; status: string }[], fallbackTitle: string, resumedFromRuntimeId?: string, originPrompt?: string, carry?: PlannedCarry) {
    const prior = await this.readAsync(runtimeId);
    if (prior && (prior.status !== 'running' || prior.ownerPid !== this.ownerPid)) return;
    const now = Date.now();
    // originPrompt is set exactly once: prior record wins, then carried (resume), then the new turn message.
    const origin = prior?.originPrompt || carry?.originPrompt || String(originPrompt || '').trim().slice(0, PLANNED_ORIGIN_PROMPT_MAX) || undefined;
    const pendingActivity = this.takePendingActivity(runtimeId);
    const backgroundAgent = prior?.backgroundAgent || carry?.backgroundAgent;
    const activity = [...(prior?.activity || carry?.activity || []), ...pendingActivity].slice(-PLANNED_ACTIVITY_MAX);
    await this.writeAsync({
      id: `chat-plan:${runtimeId}`, sourceKind: 'planned_chat', runtimeId, ownerPid: this.ownerPid, sessionId,
      title: String(payload.taskSummary || prior?.title || fallbackTitle || 'Planned chat').slice(0, 240),
      status: 'running', createdAt: prior?.createdAt || now, updatedAt: now,
      ...((resumedFromRuntimeId || prior?.resumedFromRuntimeId) ? { resumedFromRuntimeId: resumedFromRuntimeId || prior?.resumedFromRuntimeId } : {}),
      ...(origin ? { originPrompt: origin } : {}),
      ...(prior?.steerReceipts ? { steerReceipts: prior.steerReceipts } : {}),
      ...(activity.length ? { activity } : {}),
      ...(backgroundAgent ? { backgroundAgent } : {}),
      runtimeProgress: { source: 'declared', activeIndex: Math.max(-1, Math.min(items.length, Number(payload.activeIndex) || 0)), updatedAt: now, items: applyPlannedItemTiming(items, prior?.runtimeProgress?.items || carry?.items, now) },
    });
    this.lastActivityWrite.set(runtimeId, now);
    // Only an accepted write re-enters bookkeeping; a run finished meanwhile stays closed.
    if (!this.finished.has(runtimeId)) this.known.add(runtimeId);
  }
  /** Reserves destination ordering synchronously: the source read runs inside runtimeId's chain, so a finish() called meanwhile lands after this write. */
  resume(priorRuntimeId: string, runtimeId: string, sessionId: string, backgroundAgent?: PlannedBackgroundAgent, assignment?: string): Promise<void> {
    if (this.finished.has(runtimeId)) return Promise.resolve();
    this.writerSessions.set(runtimeId, sessionId);
    return this.enqueue(runtimeId, async () => {
      const prior = await this.readAsync(priorRuntimeId);
      if (!prior) return;
      const payload = { ...prior.runtimeProgress, taskSummary: prior.title };
      const items = this.normalizeProgress(payload);
      if (!items) return;
      // A restarted agent is a new run with its own message; the same agent continuing keeps its first one.
      const restarted = !!backgroundAgent && !!assignment && prior.backgroundAgent?.id !== backgroundAgent.id;
      const originPrompt = restarted ? assignment.trim().slice(0, PLANNED_ORIGIN_PROMPT_MAX) : prior.originPrompt;
      await this.writeProgress(runtimeId, sessionId, payload, items, prior.title, priorRuntimeId, undefined, { originPrompt, activity: prior.activity, items: prior.runtimeProgress.items, backgroundAgent: backgroundAgent || prior.backgroundAgent });
    });
  }

  /** SSE hook: bounded in-memory enqueue only (ring capped at PLANNED_ACTIVITY_MAX). Never touches the filesystem. */
  activity(runtimeId: string, entry: PlannedRunActivity): void {
    if (!this.known.has(runtimeId)) return;
    const buffer = this.pending.get(runtimeId) || [];
    buffer.push(entry);
    this.pending.set(runtimeId, buffer.slice(-PLANNED_ACTIVITY_MAX));
    if (this.timers.has(runtimeId)) return;
    const wait = Math.max(0, this.activityFlushMs - (Date.now() - (this.lastActivityWrite.get(runtimeId) || 0)));
    const timer = setTimeout(() => { this.timers.delete(runtimeId); void this.flushActivity(runtimeId); }, wait);
    (timer as any).unref?.();
    this.timers.set(runtimeId, timer);
  }
  flushActivity(runtimeId: string): Promise<void> {
    if (!this.pending.get(runtimeId)?.length) return this.chains.get(runtimeId) || Promise.resolve();
    return this.enqueue(runtimeId, async () => {
      const entries = this.takePendingActivity(runtimeId);
      if (!entries.length) return;
      const row = await this.readAsync(runtimeId);
      if (!row || row.status !== 'running' || row.ownerPid !== this.ownerPid) return;
      row.activity = [...(row.activity || []), ...entries].slice(-PLANNED_ACTIVITY_MAX);
      row.updatedAt = Date.now();
      this.lastActivityWrite.set(runtimeId, row.updatedAt);
      await this.writeAsync(row);
    });
  }
  /** The run is waiting on a command that is still running. True when the progress time was saved. */
  async liveWait(runtimeId: string): Promise<boolean> {
    const now = Date.now();
    if (!this.known.has(runtimeId) || now - (this.lastActivityWrite.get(runtimeId) || 0) < LIVE_WAIT_PROGRESS_MS) return false;
    this.lastActivityWrite.set(runtimeId, now);
    let saved = false;
    await this.enqueue(runtimeId, async () => {
      const row = await this.readAsync(runtimeId);
      if (!row || row.status !== 'running' || row.ownerPid !== this.ownerPid) return;
      row.updatedAt = Date.now();
      await this.writeAsync(row);
      saved = true;
    });
    return saved;
  }
  /** `takeover`: the caller has claimed this run from a gateway that is gone. */
  finish(runtimeId: string, status: Exclude<PlannedRunStatus, 'running'>, attentionMessage?: string, takeover = false): Promise<void> {
    this.known.delete(runtimeId); this.lastActivityWrite.delete(runtimeId); this.markFinished(runtimeId);
    return this.enqueue(runtimeId, async () => {
      // Drain queued activity as part of the terminal write, in the same serialized chain.
      const entries = this.takePendingActivity(runtimeId);
      const row = await this.readAsync(runtimeId);
      if (!row || row.status !== 'running' || (row.ownerPid !== this.ownerPid && !takeover)) return;
      row.ownerPid = this.ownerPid;
      if (entries.length) row.activity = [...(row.activity || []), ...entries].slice(-PLANNED_ACTIVITY_MAX);
      // A turn ending is not evidence that its declared work finished.
      const done = row.runtimeProgress.items.length > 0 && row.runtimeProgress.items.every(item => ['done', 'completed', 'skipped'].includes(item.status));
      // A background agent is one-shot: its run outcome is final, and there is no turn left to resume.
      row.status = row.backgroundAgent ? status : status === 'cancelled' ? 'cancelled' : status === 'completed' && done ? 'completed' : 'paused';
      if (attentionMessage) row.attentionMessage = attentionMessage.slice(0, 320);
      row.updatedAt = Date.now();
      if (['completed', 'cancelled', 'failed'].includes(row.status)) row.completedAt = row.updatedAt;
      else delete row.completedAt;
      if (row.status === 'completed') {
        row.runtimeProgress.items = row.runtimeProgress.items.map(item => (item.status === 'in_progress' || item.status === 'running') ? { ...item, completedAt: item.completedAt || row.completedAt } : item);
      }
      await this.writeAsync(row);
    });
  }
  async steer(runtimeId: string, clientId: string, message: string, live: (row: PlannedChatRun) => boolean, dispatch: (row: PlannedChatRun) => boolean) {
    let status = 503;
    await this.enqueue(runtimeId, async () => {
      const row = await this.readAsync(runtimeId);
      if (!row || row.id !== `chat-plan:${runtimeId}`) { status = 409; return; }
      const key = createHash('sha256').update(JSON.stringify([row.sessionId, row.id, runtimeId, clientId])).digest('hex');
      const hash = createHash('sha256').update(message).digest('hex');
      const receipts = row.steerReceipts ??= [];
      const prior = receipts.find(r => r.key === key);
      if (prior) { status = prior.hash !== hash ? 409 : prior.accepted ? 200 : 503; return; }
      if (row.ownerPid !== this.ownerPid || row.status !== 'running' || this.finished.has(runtimeId) || !live(row)) { status = 409; return; }
      // Never evict an ID while this runtime can still accept a retry.
      if (receipts.length >= 128) { status = 429; return; }
      const receipt = { key, hash, accepted: false };
      receipts.push(receipt);
      await this.writeAsync(row);
      const saved = await this.readAsync(runtimeId);
      if (!saved?.steerReceipts?.some(r => r.key === key && r.hash === hash && !r.accepted)) return;
      // No await between the second live check and local injection.
      if (this.finished.has(runtimeId) || !live(row) || !dispatch(row)) return;
      receipt.accepted = true;
      await this.writeAsync(row);
      status = 200;
    });
    return status;
  }
  get(runtimeId: string) {
    const row = this.read(runtimeId);
    if (row) delete row.steerReceipts;
    return row;
  }
  resumablePredecessor(sessionId: string, id: string, runtimeId?: string) {
    const prior = this.get(id);
    if (!prior || prior.sessionId !== sessionId || prior.backgroundAgent || prior.status === 'cancelled') return;
    if (prior.runtimeProgress.items.every(item => ['done', 'completed', 'skipped'].includes(item.status))) return;
    // Crash recovery pre-links its own run. A different successor already took this plan.
    if (this.rows().some(row => row.sessionId === sessionId && row.resumedFromRuntimeId === id && row.runtimeId !== runtimeId)) return;
    return prior;
  }
  list(liveRuntimeIds: Set<string>, pending: PendingRequest[] = []) {
    const rows = this.rows().sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt);
    const newestRunning = new Map<string, string>();
    const effective = (row: PlannedChatRun): PlannedRunStatus => {
      if (row.status === 'cancelled') return 'cancelled';
      if (row.status === 'running') return (row.ownerPid === this.ownerPid ? !liveRuntimeIds.has(row.runtimeId) : !this.alive(row.ownerPid)) ? (row.backgroundAgent ? 'interrupted' : 'paused') : 'running';
      if (row.backgroundAgent) return row.status;
      return row.status === 'completed' && row.runtimeProgress.items.every(item => ['done', 'completed', 'skipped'].includes(item.status)) ? 'completed' : 'paused';
    };
    for (const row of rows) if (effective(row) === 'running' && !newestRunning.has(row.sessionId)) newestRunning.set(row.sessionId, row.runtimeId);
    const newest = new Map<string, string>();
    for (const row of rows) if (!newest.has(row.sessionId)) newest.set(row.sessionId, row.runtimeId);
    const superseded = new Set(rows.map(row => row.resumedFromRuntimeId).filter(Boolean));
    return rows.filter(row => !superseded.has(row.runtimeId)).map(row => {
      const { activity, originPrompt, steerReceipts, ...rest } = row;
      const last = Array.isArray(activity) && activity.length ? activity[activity.length - 1] : undefined;
      return {
        ...rest,
        status: effective(row) === 'running' && newestRunning.get(row.sessionId) === row.runtimeId && pending.some(item => item.sessionId === row.sessionId && (typeof item.createdAt === 'number' ? item.createdAt : Date.parse(String(item.createdAt || ''))) >= row.createdAt) ? 'awaiting_user_input' : effective(row),
        source: row.backgroundAgent ? 'Background agent' : 'Chat', channel: row.backgroundAgent ? 'Background agent' : 'Chat', startedAt: row.createdAt, lastProgressAt: row.updatedAt,
        currentStepIndex: row.runtimeProgress.activeIndex, supportedActions: effective(row) === 'paused' && newest.get(row.sessionId) === row.runtimeId && !pending.some(item => item.sessionId === row.sessionId) ? ['open_chat', 'resume'] : ['open_chat'],
        // Compact list fields; full originPrompt/activity come from the detail route.
        ...(originPrompt ? { originalAssignment: String(originPrompt).slice(0, 280) } : {}),
        ...(last ? { lastToolCall: { name: last.name, kind: last.kind, t: last.t } } : {}),
        activityCount: Array.isArray(activity) ? activity.length : 0,
      };
    });
  }
}



let cached: { directory: string; store: PlannedChatRunStore } | undefined;
function store() {
  const directory = path.join(getConfig().getConfigDir(), 'planned-chat-runs');
  if (cached?.directory !== directory) cached = { directory, store: new PlannedChatRunStore(directory) };
  return cached.store;
}
export function recordPlannedChatProgress(runtimeId: string, sessionId: string, payload: any, title: string, resumedFromRuntimeId?: string, originPrompt?: string, backgroundAgent?: PlannedBackgroundAgent) {
  try {
    // Serialized async write; broadcast only after it lands.
    const prior = !backgroundAgent && !resumedFromRuntimeId && payload?.reason === 'plan_resumed' ? findResumableChatPlan(sessionId, 'Continue') : undefined;
    void store().progress(runtimeId, sessionId, payload, title, resumedFromRuntimeId || prior?.runtimeId, originPrompt, backgroundAgent ? { backgroundAgent } : prior && { originPrompt: prior.originPrompt, activity: prior.activity, items: prior.runtimeProgress.items }).then(() => {
      if (payload?.source === 'declared') broadcastWS({ type: 'planned_chat_updated', runtimeId, sessionId });
    }).catch(error => console.warn('[planned-chat] Could not save progress:', error));
  } catch (error) { console.warn('[planned-chat] Could not save progress:', error); }
}
/** Feed chat SSE events into the planned-run activity ring. Never throws, never blocks on IO for unplanned chats. */
export function recordPlannedChatActivity(runtimeId: string, event: string, data: any) {
  const waiting = isLiveProcessWait(event, data);
  if (!waiting && event !== 'tool_call' && event !== 'tool_result') return;
  try {
    if (waiting) {
      void store().liveWait(runtimeId).then(saved => { if (saved) broadcastWS({ type: 'planned_chat_updated', runtimeId }); })
        .catch(error => console.warn('[planned-chat] Could not record a live wait:', error));
      return;
    }
    const entry = plannedActivityFromSse(event, data);
    if (entry) store().activity(runtimeId, entry);
  } catch (error) { console.warn('[planned-chat] Could not record activity:', error); }
}
export function resumePlannedChatRun(priorRuntimeId: string, runtimeId: string, sessionId: string, backgroundAgent?: PlannedBackgroundAgent, assignment?: string) {
  try { void store().resume(priorRuntimeId, runtimeId, sessionId, backgroundAgent, assignment).catch(error => console.warn('[planned-chat] Could not link recovery:', error)); }
  catch (error) { console.warn('[planned-chat] Could not link recovery:', error); }
}
export function finishPlannedChatRun(runtimeId: string, status: Exclude<PlannedRunStatus, 'running'>, attentionMessage?: string, takeover = false) {
  try { void store().finish(runtimeId, status, attentionMessage, takeover).then(() => broadcastWS({ type: 'planned_chat_updated', runtimeId })).catch(error => console.warn('[planned-chat] Could not save outcome:', error)); }
  catch (error) { console.warn('[planned-chat] Could not save outcome:', error); }
}
export function listPlannedChatRuns(pending: PendingRequest[] = []) {
  return store().list(new Set(listLiveRuntimes().filter(r => r.kind === 'main_chat' || r.kind === 'background_agent').map(r => r.id)), pending);
}
/** Exact stored lineage only. Do not scan the entire task list for each Activity page. */
export function steerPlannedRun(...args: Parameters<PlannedChatRunStore['steer']>) { return store().steer(...args); }
export function readActivityRun(runtimeId: string) { return store().get(runtimeId); }

/** Full planned run (origin prompt + activity) for the task detail view. id may be `chat-plan:<runtimeId>`. */
export function getPlannedChatRunDetail(id: string, pending: PendingRequest[] = []) {
  const runtimeId = String(id || '').replace(/^chat-plan:/, '');
  if (!runtimeId) return undefined;
  const row = store().get(runtimeId);
  if (!row) return undefined;
  const listed = listPlannedChatRuns(pending).find(item => item.runtimeId === runtimeId);
  return { ...(listed || {}), ...row, status: listed?.status || row.status, originalAssignment: row.originPrompt, activity: row.activity || [] };
}


const CONTINUATION = /^(?:continue|resume|pick up|keep going)(?:\s+(?:the |this |that )?(?:paused |previous )?(?:plan|task))?[.!]?$/i;

/** Read after the outgoing owner's queued checkpoint, not merely its retirement. */
export async function resolveResumableChatPlan(sessionId: string, message: string, predecessorRuntimeId?: string, runtimeId?: string) {
  if (predecessorRuntimeId === undefined && !CONTINUATION.test(message.trim())) return undefined;
  // A manual continuation may still be committing the successor, not the predecessor.
  if (!await store().waitForWrites(sessionId)) throw new Error(CHECKPOINT_STILL_SAVING);
  return findResumableChatPlan(sessionId, message, predecessorRuntimeId, runtimeId);
}

/** The Tasks action must recheck eligibility after the clicked run and any newer plan have settled. */
export async function waitForPlannedChatResume(id: string) {
  const runtimeId = String(id || '').replace(/^chat-plan:/, '');
  const current = store();
  const sid = current.sessionForRun(runtimeId);
  return sid ? current.waitForWrites(sid) : current.waitForWrites(undefined, runtimeId);
}

/** Explicit continuation only; unrelated messages never adopt a previous plan. */
export function findResumableChatPlan(sessionId: string, message: string, predecessorRuntimeId?: string, runtimeId?: string) {
  if (predecessorRuntimeId !== undefined) return store().resumablePredecessor(sessionId, predecessorRuntimeId, runtimeId);
  if (!CONTINUATION.test(message.trim())) return undefined;
  const newest = listPlannedChatRuns().find(row => row.sessionId === sessionId);
  if (newest?.backgroundAgent) return undefined;
  if (newest?.status === 'paused') return store().get(newest.runtimeId);
  return newest?.status === 'running' && newest.resumedFromRuntimeId ? store().get(newest.runtimeId) : undefined;
}
