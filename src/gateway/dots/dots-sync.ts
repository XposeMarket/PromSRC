/**
 * Keeps each OpenAI dot's single conversation mirrored into ONE Prometheus chat
 * (`dot_<room>`). A dot is a contact, not a chat factory: there is no "new chat"
 * with a dot, so the chat is created here, never from the new-chat picker.
 *
 * - First sync imports the recent history and leaves the chat read.
 * - Later syncs append anything new (messages the dot posts on its own, or the
 *   user sends from ChatGPT) and leave the chat unread, so it surfaces in
 *   Priority mode and the mobile inbox like any Prometheus chat.
 * - Rooms with a turn in flight are skipped; the turn records its own messages.
 * Seen message ids live in <configDir>/dots/state.json.
 */
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { broadcastWS } from '../comms/broadcaster';
import {
  addMessage,
  flushSession,
  getSession,
  getSessionExternalAgent,
  markSessionReadForMobile,
  sessionReadEvent,
  renameSession,
  setSessionExternalAgent,
} from '../session';
import { getExternalAgentEntry, updateExternalAgentEntry } from '../external-agents/store';
import { compareDotTime, DotsApiError, isDotsAuthError, listDots, listRoomPage, type DotInfo, type DotMessage, type DotPosition } from './dots-api';

export const DOTS_AGENT_ID = 'openai-dots' as const;
const MAX_SEEN = 400;
const FIRST_SYNC_LIMIT = 20;
const SYNC_LIMIT = 32; // ChatGPT's maximum page size
const DOTS_CACHE_MS = 5 * 60_000;
const POLL_MS = 45_000;

/**
 * A send whose answer never came back. It is kept until ChatGPT's own history settles it, with no time
 * limit and whatever else is sent meanwhile, so a retry of the same words can't post twice.
 * landedAt = it did reach the dot: the next send of the same words is answered once without posting again.
 */
export interface UncertainSend { token: string; textHash: string; at: number; landedAt?: number; noted?: boolean }
/** Unanswered sends per room. None is ever dropped to make room: past this many, a new send is refused. */
const MAX_UNCERTAIN = 50;
export const DOT_TOO_MANY_TEXT = 'Not sent: too many earlier messages to this dot are still unconfirmed. Try again in a few minutes.';
/** How long a send known to have arrived is remembered for that one "already sent" answer. */
const LANDED_KEEP_MS = 24 * 60 * 60_000;
/** No request is still on its way this long after it was sent. */
const NEVER_ARRIVED_MS = 15 * 60_000;
/** How far before the send the fetched history must reach, so a clock difference cannot fake it. */
const REACH_BACK_MS = 10 * 60_000;
/**
 * floorAt, floorSubMs and floorId identify the oldest raw row on the first sync, even if
 * the entire window was deleted. Legacy rooms only have millisecond precision.
 * lastAt is the older, moving boundary and is only read to upgrade rooms saved before floorAt.
 * sent = idempotency tokens of messages sent from Prometheus (never mirrored back as ChatGPT messages).
 */
interface RoomState { syncHead?: string; sessionId: string; seen: string[]; syncedAt?: number; lastAt?: number; floorAt?: number; floorSubMs?: number; floorId?: string; sent?: string[]; uncertain?: UncertainSend | UncertainSend[] }
/** savedAt is a per-process monotonic save time; it decides between state.json and an exit recovery snapshot. */
interface DotsState { version: 1; rooms: Record<string, RoomState>; savedAt?: number }

function statePath(): string {
  return path.join(getConfig().getConfigDir(), 'dots', 'state.json');
}

/*
 * Writes are serialized and asynchronous (tmp file + rename on libuv's thread pool). A synchronous
 * write of this small file once froze the whole gateway for 10.9 s (Nov 28 2026: writeFileSync
 * stuck behind disk/antivirus contention inside rememberSeen). Until a write lands, readers get the
 * pending state, so every caller still reads its own writes; process exit flushes synchronously.
 */
let pendingState: { file: string; state: DotsState } | null = null;
let flushing: Promise<void> | null = null;
let exitFlushInstalled = false;
let lastWriteError: unknown = null;
let retryDelayMs = 1_000;
let retryTimer: NodeJS.Timeout | null = null;
let inflightTmp: string | null = null;

function startFlush(): void {
  if (!flushing) flushing = flushStateWrites().finally(() => { flushing = null; });
}

/** A failed write is retried with backoff (1 s doubling to 30 s) while unsaved state remains. */
function scheduleRetry(): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; if (pendingState) startFlush(); }, retryDelayMs);
  retryTimer.unref?.();
  retryDelayMs = Math.min(30_000, retryDelayMs * 2);
}

let lastSavedAt = 0;
function nextSavedAt(): number {
  lastSavedAt = Math.max(Date.now(), lastSavedAt + 1);
  return lastSavedAt;
}

function exitSnapshotPath(file: string): string {
  return `${file}.exit.json`;
}

/*
 * Exit-time save. An async write may still be queued on the thread pool with an older snapshot.
 * Removing its tmp file first makes that rename fail instead of landing after this one; ENOENT means
 * it already landed (the rename below replaces it) or never got its file (its rename can no longer be
 * submitted once the process is exiting). If the tmp cannot be removed (EBUSY/EPERM), the older
 * rename may still win the race for state.json, so the snapshot is also written to a recovery file
 * with a newer savedAt; the next start adopts whichever of the two is newer.
 */
function writeExitSnapshot(): void {
  const pending = pendingState;
  if (!pending) return;
  try {
    let cancelled = true;
    if (inflightTmp) {
      try { fs.unlinkSync(inflightTmp); } catch (error: any) { if (error?.code !== 'ENOENT') cancelled = false; }
    }
    fs.mkdirSync(path.dirname(pending.file), { recursive: true });
    const body = JSON.stringify({ ...pending.state, savedAt: nextSavedAt() }, null, 2);
    if (!cancelled) {
      const recovery = exitSnapshotPath(pending.file);
      const recoveryTmp = `${recovery}.${process.pid}.tmp`;
      fs.writeFileSync(recoveryTmp, body);
      fs.renameSync(recoveryTmp, recovery);
    }
    const tmp = `${pending.file}.${process.pid}.exit.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, pending.file);
  } catch { /* best effort at exit */ }
}

function installExitFlush(): void {
  if (exitFlushInstalled) return;
  exitFlushInstalled = true;
  process.once('exit', writeExitSnapshot);
}

async function flushStateWrites(): Promise<void> {
  while (pendingState) {
    const { file, state } = pendingState;
    const snapshot = JSON.stringify(state, null, 2);
    const body = JSON.stringify({ ...state, savedAt: nextSavedAt() }, null, 2);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    inflightTmp = tmp;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(tmp, body);
      await fs.promises.rename(tmp, file);
      inflightTmp = null;
    } catch (error: any) {
      inflightTmp = null;
      await fs.promises.unlink(tmp).catch(() => undefined);
      // Readers keep seeing the pending state; a backoff retry, the next write or exit saves it.
      lastWriteError = error;
      console.warn('[dots] state write failed:', String(error?.message || error).slice(0, 200));
      scheduleRetry();
      return;
    }
    lastWriteError = null;
    retryDelayMs = 1_000;
    // Callers mutate the state object in place, so compare content, not just identity.
    if (pendingState?.file === file && pendingState.state === state && JSON.stringify(state, null, 2) === snapshot) pendingState = null;
  }
}

/**
 * Resolves once the current Dots state is on disk; rejects if it still cannot be saved after a
 * few immediate attempts. Send paths await this before posting (the idempotency token must be
 * durable first); tests await it before reading state.json.
 */
export async function flushDotsState(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    while (flushing) await flushing;
    if (!pendingState) return;
    startFlush();
  }
  while (flushing) await flushing;
  if (pendingState) {
    const reason = String((lastWriteError as any)?.message || lastWriteError || 'unknown error');
    throw new Error(`Dots state could not be saved: ${reason}`);
  }
}

const exitSnapshotChecked = new Set<string>();

function readState(): DotsState {
  const file = statePath();
  if (pendingState && pendingState.file === file) return pendingState.state;
  let main: any = null;
  try { main = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  if (!exitSnapshotChecked.has(file)) {
    exitSnapshotChecked.add(file);
    const adopted = adoptExitSnapshot(file, main);
    if (adopted) return adopted;
  }
  if (main && typeof main === 'object' && main.rooms && typeof main.rooms === 'object') return { version: 1, rooms: main.rooms };
  return { version: 1, rooms: {} };
}

/** Once per state file: a recovery snapshot from an exit that could not cancel a queued write wins if newer. */
function adoptExitSnapshot(file: string, main: any): DotsState | null {
  const recovery = exitSnapshotPath(file);
  let saved: any = null;
  try { saved = JSON.parse(fs.readFileSync(recovery, 'utf8')); } catch { return null; }
  const valid = saved && typeof saved === 'object' && saved.rooms && typeof saved.rooms === 'object';
  if (!valid || !(Number(saved.savedAt || 0) > Number(main?.savedAt || 0))) {
    void fs.promises.unlink(recovery).catch(() => undefined);
    return null;
  }
  const state: DotsState = { version: 1, rooms: saved.rooms };
  writeState(state);
  // The recovery file is removed only once its content is in state.json.
  void flushDotsState().then(() => fs.promises.unlink(recovery)).catch(() => undefined);
  return state;
}

/** Test hooks: run the exit-time save; drop in-memory write state as a dying process would; recheck recovery files. */
export function __writeDotsExitSnapshotForTests(): void { writeExitSnapshot(); }
export function __simulateDotsProcessDeathForTests(): void {
  pendingState = null;
  flushing = null;
  inflightTmp = null;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  exitSnapshotChecked.clear();
}

function writeState(state: DotsState): void {
  pendingState = { file: statePath(), state };
  installExitFlush();
  startFlush();
}

export function dotSessionId(roomId: string): string {
  return `dot_${String(roomId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64)}`;
}

export function isDotSessionId(sessionId: string): boolean {
  return /^dot_[A-Za-z0-9]+$/.test(String(sessionId || ''));
}

/** Record message ids as already mirrored (the turn adapter calls this for its own sends/replies). */
export function rememberSeen(roomId: string, ids: string[], options: { syncHead?: string; synced?: boolean; lastAt?: number; floor?: DotPosition } = {}): void {
  const clean = ids.map((id) => String(id || '').trim()).filter(Boolean);
  const state = readState();
  const room = state.rooms[roomId] || { sessionId: dotSessionId(roomId), seen: [] };
  const seen = new Set(room.seen);
  for (const id of clean) seen.add(id);
  room.seen = [...seen].slice(-MAX_SEEN);
  if (options.syncHead) room.syncHead = options.syncHead;
  if (options.synced) room.syncedAt = Date.now();
  if (Number(options.lastAt) > 0) room.lastAt = Math.max(Number(room.lastAt || 0), Number(options.lastAt));
  // Set once and never moved.
  if (options.floor && room.floorAt === undefined) {
    room.floorAt = options.floor.at;
    room.floorSubMs = options.floor.subMs;
    room.floorId = options.floor.id;
  }
  state.rooms[roomId] = room;
  writeState(state);
}

/** Ids already mirrored into the room's chat. */
export function getSeenIds(roomId: string): Set<string> {
  return new Set(readState().rooms[roomId]?.seen || []);
}

/** Mirrored into the chat in memory but not yet confirmed on disk, per room. Never marked seen until saved. */
const unsavedMirrored = new Map<string, Set<string>>();

/** Record the token of a message sent from Prometheus, before it goes out. */
export function rememberSent(roomId: string, token: string): void {
  const state = readState();
  const room = state.rooms[roomId] || { sessionId: dotSessionId(roomId), seen: [] };
  room.sent = [...new Set([...(room.sent || []), token])].slice(-50);
  state.rooms[roomId] = room;
  writeState(state);
}

/** Rooms saved before there could be several hold a single entry. */
function uncertainOf(room: RoomState | undefined): UncertainSend[] {
  const raw = room?.uncertain;
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((entry) => entry && typeof entry.token === 'string');
}

function saveUncertain(roomId: string, change: (list: UncertainSend[]) => UncertainSend[]): void {
  const state = readState();
  const room = state.rooms[roomId] || { sessionId: dotSessionId(roomId), seen: [] };
  const next = change(uncertainOf(room));
  if (next.length) room.uncertain = next; else delete room.uncertain;
  state.rooms[roomId] = room;
  writeState(state);
}

export function getUncertainSends(roomId: string): UncertainSend[] {
  return uncertainOf(readState().rooms[roomId]);
}

/** Remember a send before it goes out. Other unanswered sends in the room are kept; none is pushed out. */
export function addUncertainSend(roomId: string, value: UncertainSend): void {
  const open = getUncertainSends(roomId).filter((entry) => !entry.landedAt && entry.token !== value.token);
  if (open.length >= MAX_UNCERTAIN) throw new Error(DOT_TOO_MANY_TEXT);
  saveUncertain(roomId, (list) => [...list.filter((entry) => entry.token !== value.token), value]);
}

/** A retry found the earlier send in the room. Saved at once, so it holds even if the turn ends before the chat is told. */
export function markUncertainLanded(roomId: string, token: string): void {
  saveUncertain(roomId, (list) => list.map((entry) => (entry.token === token && !entry.landedAt ? { ...entry, landedAt: Date.now() } : entry)));
}

/** The chat line for these sends is saved, so it is not added again. */
export function markUncertainNoted(roomId: string, tokens: string[]): void {
  saveUncertain(roomId, (list) => list.map((entry) => (tokens.includes(entry.token) ? { ...entry, noted: true } : entry)));
}

/** The send was answered, clearly refused, or its "already sent" answer was given. */
export function clearUncertainSend(roomId: string, token: string): void {
  if (getUncertainSends(roomId).some((entry) => entry.token === token)) saveUncertain(roomId, (list) => list.filter((entry) => entry.token !== token));
}

/**
 * Settle unanswered sends against the room's own history. Returns the ones known to have arrived
 * that the chat has not been told about yet.
 */
export function settleUncertainSends(roomId: string, messages: DotMessage[]): UncertainSend[] {
  if (!getUncertainSends(roomId).length) return [];
  const now = Date.now();
  const tokens = new Set(messages.map((msg) => msg.requestId).filter(Boolean));
  const oldest = messages.length ? Math.min(...messages.map((msg) => msg.at)) : 0;
  saveUncertain(roomId, (list) => list.flatMap((entry) => {
    if (entry.landedAt) return now - entry.landedAt < LANDED_KEEP_MS ? [entry] : [];
    if (tokens.has(entry.token)) return [{ ...entry, landedAt: now }];
    // Forgotten only on evidence: old enough that no request is still on its way, and missing from a
    // history that reaches well back past it. Without both it stays, however long that takes.
    const reachesBack = oldest > 0 && oldest < entry.at - REACH_BACK_MS;
    return reachesBack && now - entry.at > NEVER_ARRIVED_MS ? [] : [entry];
  }));
  return getUncertainSends(roomId).filter((entry) => entry.landedAt && !entry.noted);
}

/** Shown once when a send that looked failed turns out to have reached the dot. */
export function dotLandedText(text: string): string {
  const preview = String(text || '').replace(/\s+/g, ' ').trim();
  const quoted = preview ? ` "${preview.length > 80 ? `${preview.slice(0, 77)}...` : preview}"` : '';
  return `_Your message${quoted} did reach your dot, even though the send looked like it failed. No need to send it again._`;
}

const busyRooms = new Map<string, number>();
const syncingRooms = new Set<string>();

/** A saved turn can still be flushing its acknowledgement when the next turn starts. */
export function holdDotRoom(roomId: string): () => void {
  busyRooms.set(roomId, (busyRooms.get(roomId) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const remaining = (busyRooms.get(roomId) ?? 1) - 1;
    if (remaining) busyRooms.set(roomId, remaining);
    else busyRooms.delete(roomId);
  };
}

export function dotsEnabled(): boolean {
  const entry = getExternalAgentEntry(DOTS_AGENT_ID);
  return entry.enabled === true && entry.lastStatus === 'ready';
}

let dotsCache: { at: number; dots: DotInfo[] } | null = null;
export async function getDots(fresh = false, signal?: AbortSignal): Promise<DotInfo[]> {
  if (!fresh && dotsCache && Date.now() - dotsCache.at < DOTS_CACHE_MS) return dotsCache.dots;
  const dots = await listDots(signal);
  dotsCache = { at: Date.now(), dots };
  return dots;
}

/** Chat title for a dot: its own name, capitalized ("dot" -> "Dot"); "Dot" when unnamed. */
export function dotTitle(name: string): string {
  const clean = String(name || '').trim();
  if (!clean || /^your dot$/i.test(clean)) return 'Dot';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/** The one Prometheus chat for this dot, bound to the openai-dots agent. */
export function ensureDotSession(dot: DotInfo): string {
  const sessionId = dotSessionId(dot.roomId);
  const session = getSession(sessionId);
  const title = dotTitle(dot.name);
  if (session.title !== title) {
    try { renameSession(sessionId, title); } catch { /* cosmetic */ }
  }
  const binding = getSessionExternalAgent(sessionId);
  if (!binding || binding.agentId !== DOTS_AGENT_ID || binding.upstreamSessionId !== dot.roomId) {
    setSessionExternalAgent(sessionId, {
      version: 1,
      agentId: DOTS_AGENT_ID,
      cwd: binding?.cwd || getConfig().getWorkspacePath(),
      upstreamSessionId: dot.roomId,
      boundAt: binding?.boundAt || new Date().toISOString(),
    });
  }
  return sessionId;
}

function mirror(sessionId: string, msg: DotMessage): void {
  const base = { content: msg.text, timestamp: msg.at || Date.now() };
  addMessage(sessionId, (msg.fromDot
    // Mirrored, not worked on here: no "Worked for 0s" row.
    ? { ...base, role: 'assistant', suppressWorkTimer: true, externalAgent: { agentId: DOTS_AGENT_ID, status: 'completed' }, ...(msg.trigger === 'parent_notification' ? { dotInitiated: true } : {}) }
    : { ...base, role: 'user', channel: 'web', channelLabel: 'ChatGPT' }) as any,
  { disableCompactionCheck: true, disableMemoryFlushCheck: true });
}

/** "Did reach your dot" lines that are in the open chat but not yet confirmed on disk, by send token. */
const notedUnsaved = new Set<string>();

/** A line from Prometheus in the dot's chat, not a message from the dot. */
function addNote(sessionId: string, content: string, timestamp: number): void {
  addMessage(sessionId, { role: 'assistant', content, timestamp, suppressWorkTimer: true, externalAgent: { agentId: DOTS_AGENT_ID, status: 'completed' } } as any,
    { disableCompactionCheck: true, disableMemoryFlushCheck: true });
}

/** Shown once when a catch-up page is entirely new, because older messages may sit beyond it. */
export const DOT_GAP_TEXT = '_Some earlier messages from this dot are not shown here. Open ChatGPT to read them._';

export async function syncDotRoom(dot: DotInfo, signal?: AbortSignal): Promise<{ sessionId: string; added: number }> {
  const sessionId = ensureDotSession(dot);
  if (busyRooms.has(dot.roomId) || syncingRooms.has(dot.roomId)) return { sessionId, added: 0 };
  syncingRooms.add(dot.roomId);
  try {
    const room = readState().rooms[dot.roomId];
    // A room that only has send bookkeeping (no import yet) is still a first import.
    const first = !room || (room.floorAt === undefined && !Number(room.lastAt));
    let page = await listRoomPage(dot.roomId, first ? FIRST_SYNC_LIMIT : SYNC_LIMIT, signal);
    const pages = [page.rows];
    const syncHead = page.rows.at(-1)?.id;
    const cursors = new Set<string>();
    let gap = false;
    const floor = {
      at: Number(room?.floorAt ?? room?.lastAt ?? 0),
      subMs: room?.floorSubMs ?? 0,
      id: room?.floorId || '',
    };
    const firstRow = page.rows.find(row => row.at > 0) ?? page.rows[0];
    // Rooms saved before syncHead existed stop at the first page holding a message already
    // mirrored, instead of walking back to their first-import floor on the first sync.
    const known = new Set(room?.syncHead ? [] : room?.seen || []);
    // A tie is not evidence that we've reached the old window: it can span pages.
    while (!first && !page.rows.some(row => (row.id && (row.id === room?.syncHead || row.id === floor.id || known.has(row.id)))
      || (row.at > 0 && compareDotTime(row, floor) < 0))) {
      if (!page.cursor || cursors.has(page.cursor) || pages.length >= 10) {
        gap = !!page.cursor || page.count >= SYNC_LIMIT;
        break;
      }
      if (signal?.aborted || busyRooms.has(dot.roomId) || !dotsEnabled()) return { sessionId, added: 0 };
      cursors.add(page.cursor);
      const older = await listRoomPage(dot.roomId, SYNC_LIMIT, signal, page.cursor);
      if (older.rows.length && page.rows.length && older.rows.every(row =>
        page.rows.some(p => p.id === row.id) || compareDotTime(row, page.rows[0]) > 0)) { gap = true; break; }
      page = older;
      pages.unshift(page.rows);
    }
    const rows = [...new Map(pages.flat().map(row => [row.id, row])).values()].sort(compareDotTime);
    const messages = rows.flatMap(row => row.message ? [row.message] : []);
    // A turn may have started while the request was out (it owns the room now), or Dots was turned off.
    if (busyRooms.has(dot.roomId) || signal?.aborted || !dotsEnabled()) return { sessionId, added: 0 };
    // Unanswered sends are settled against this history. One that did arrive is said so in the chat, once,
    // so it is not sent again by hand.
    const arrived = settleUncertainSends(dot.roomId, messages);
    const landed = arrived.filter((entry) => !notedUnsaved.has(entry.token));
    const current = readState().rooms[dot.roomId];
    const seen = new Set(current?.seen || []);
    const sent = new Set(current?.sent || []);
    // Messages are matched by id, not by time, so one that arrived before a newer mirrored
    // message is still picked up. Only history older than the first import stays out, so a
    // wider page never back-fills old history at the bottom of the chat.
    const waiting = unsavedMirrored.get(dot.roomId) || new Set<string>();
    // Stable page order breaks exact timestamp ties. Never assume IDs sort by time.
    const floorIndex = floor.id ? rows.findIndex(row => row.id === floor.id) : -1;
    const fresh: DotMessage[] = [];
    rows.forEach((row, index) => {
      const msg = row.message;
      if (!msg || seen.has(msg.id) || waiting.has(msg.id) || (msg.requestId && sent.has(msg.requestId))) return;
      const order = compareDotTime(row, floor);
      if (first || order > 0 || (order === 0 && row.at > 0 && index > floorIndex)) fresh.push(msg);
    });
    // ChatGPT's page size is the limit of what can be caught up. A full page with nothing
    // already mirrored means older messages may be missing, so the chat says so.
    if (gap && fresh.length && !waiting.size) {
      addNote(sessionId, DOT_GAP_TEXT, (fresh[0].at || Date.now()) - 1);
    }
    for (const msg of fresh) { mirror(sessionId, msg); waiting.add(msg.id); }
    // Saved to disk before the ids are marked seen: a crash can repeat a message, never lose one.
    // If the save fails, nothing is marked seen; the messages stay in the open chat and the save is tried again next time.
    if (waiting.size && !flushSession(sessionId)) {
      unsavedMirrored.set(dot.roomId, waiting);
    } else {
      unsavedMirrored.delete(dot.roomId);
      rememberSeen(dot.roomId, [...messages.map(msg => msg.id), ...waiting], {
        synced: true, syncHead, floor: first && firstRow ? firstRow : floor,
      });
    }
    // Said after the replies, so the chat reads in order, and marked as said only once the chat is saved.
    for (const entry of landed) {
      addNote(sessionId, dotLandedText(messages.find((msg) => msg.requestId === entry.token)?.text || ''), Date.now());
      notedUnsaved.add(entry.token);
    }
    const said = arrived.filter((entry) => notedUnsaved.has(entry.token)).map((entry) => entry.token);
    if (said.length && flushSession(sessionId)) {
      markUncertainNoted(dot.roomId, said);
      for (const token of said) notedUnsaved.delete(token);
    }
    // The seen/noted bookkeeping above reaches disk before the sync reports it, as the old
    // synchronous write did; a save that keeps failing throws, as it did before.
    await flushDotsState();
    if (fresh.length || landed.length) {
      const read = first ? markSessionReadForMobile(sessionId) : null;
      if (read) broadcastWS(sessionReadEvent(sessionId, read));
      broadcastWS({ type: 'session_history_changed', sessionId, timestamp: Date.now(), source: 'openai_dots' });
    }
    return { sessionId, added: fresh.length };
  } finally {
    syncingRooms.delete(dot.roomId);
  }
}

type SyncSummary = { dots: number; added: number; sessions: string[]; errors?: string[] };
let syncInFlight: Promise<SyncSummary> | null = null;

/** Sync every dot. No-op unless OpenAI Dots is on and ready. Single-flight: overlapping callers share one run. */
export function syncAllDots(fresh = false): Promise<SyncSummary> {
  if (!dotsEnabled()) return Promise.resolve({ dots: 0, added: 0, sessions: [] });
  // Background ticks wait out a backoff after failures; an explicit refresh always tries.
  if (!fresh && Date.now() < syncBlockedUntil) return Promise.resolve({ dots: 0, added: 0, sessions: [] });
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSyncAll(fresh).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

let syncFailures = 0;
let syncBlockedUntil = 0;
let syncAbort = new AbortController();

export const DOTS_RECONNECTING_TEXT = 'ChatGPT rejected the OpenAI sign-in. Reconnecting automatically; if this stays, sign in again in Settings > Models.';

/**
 * A rejected sign-in (already retried once with a fresh token) pauses the sync and marks Dots as
 * needing a reconnect; the poller then re-checks on its own (runDotsPollTick). Other failures back off.
 */
function noteSyncFailure(error: unknown): boolean {
  if (isDotsAuthError(error)) {
    console.warn('[dots] ChatGPT rejected the OpenAI sign-in during sync; pausing sync and reconnecting automatically.');
    updateExternalAgentEntry(DOTS_AGENT_ID, { lastStatus: 'signed_out', lastStatusText: DOTS_RECONNECTING_TEXT });
    return true;
  }
  syncFailures += 1;
  const retryAfter = error instanceof DotsApiError ? error.retryAfterMs : 0;
  syncBlockedUntil = Date.now() + Math.max(retryAfter, Math.min(15 * 60_000, POLL_MS * 2 ** Math.min(syncFailures, 5)));
  return false;
}

async function runSyncAll(fresh: boolean): Promise<SyncSummary> {
  const signal = syncAbort.signal;
  let dots: DotInfo[];
  try { dots = await getDots(fresh, signal); } catch (error) { if (!signal.aborted) noteSyncFailure(error); throw error; }
  let added = 0;
  const sessions: string[] = [];
  const errors: string[] = [];
  for (const dot of dots) {
    // Turned off or cancelled part-way: stop before touching the next dot.
    if (signal.aborted || !dotsEnabled()) break;
    try {
      const result = await syncDotRoom(dot, signal);
      added += result.added;
      sessions.push(result.sessionId);
    } catch (error: any) {
      if (signal.aborted) break;
      // One dot failing must not stop the others; report it instead of hiding it.
      errors.push(`${dot.name}: ${String(error?.message || error).slice(0, 160)}`);
      if (noteSyncFailure(error)) break;
    }
  }
  if (!errors.length) { syncFailures = 0; syncBlockedUntil = 0; }
  return { dots: dots.length, added, sessions, ...(errors.length ? { errors } : {}) };
}

/** Cancel a sync that is mid-request, so nothing is mirrored after Dots is turned off or the gateway stops. */
export function cancelDotsSync(): void {
  syncAbort.abort();
  syncAbort = new AbortController();
}

/** First automatic reconnect attempt comes on the next tick; later ones back off to this cap. */
const HEAL_BASE_MS = 60_000;
const HEAL_MAX_MS = 15 * 60_000;
let healFailures = 0;
let nextHealAt = 0;
let healing = false;

/**
 * One poller tick. Ready: sync. On but not ready (sign-in rejected, ChatGPT unreachable at the last
 * check): re-check with backoff, and sync as soon as the check says ready again. Before this, a single
 * failed check left Dots off until the user toggled it. Off: nothing, and the backoff resets.
 * `heal` is the registry's verify (passed in to keep this module free of a registry import cycle).
 */
export async function runDotsPollTick(heal?: () => Promise<unknown>): Promise<'off' | 'synced' | 'waiting' | 'healed' | 'still_down'> {
  const entry = getExternalAgentEntry(DOTS_AGENT_ID);
  if (!entry.enabled) { healFailures = 0; nextHealAt = 0; return 'off'; }
  if (entry.lastStatus === 'ready') {
    healFailures = 0;
    nextHealAt = 0;
    await syncAllDots().catch(() => undefined);
    return 'synced';
  }
  if (!heal || healing || Date.now() < nextHealAt) return 'waiting';
  healing = true;
  try { await heal(); } catch { /* the check records its own status */ } finally { healing = false; }
  if (dotsEnabled()) {
    if (healFailures) console.log(`[dots] Reconnected to ChatGPT after ${healFailures} failed check${healFailures === 1 ? '' : 's'}.`);
    healFailures = 0;
    nextHealAt = 0;
    await syncAllDots(true).catch(() => undefined);
    return 'healed';
  }
  healFailures += 1;
  nextHealAt = Date.now() + Math.min(HEAL_MAX_MS, HEAL_BASE_MS * 2 ** (healFailures - 1));
  const now = getExternalAgentEntry(DOTS_AGENT_ID);
  console.warn(`[dots] Reconnect check ${healFailures} failed (${now.lastStatus || 'unknown'}: ${String(now.lastStatusText || '').slice(0, 120)}); next try in ${Math.round((nextHealAt - Date.now()) / 1000)}s.`);
  return 'still_down';
}

/** Tests: forget the reconnect backoff. */
export function resetDotsHealForTests(): void { healFailures = 0; nextHealAt = 0; healing = false; }

let pollTimer: NodeJS.Timeout | null = null;
export function startDotsPoller(options: { intervalMs?: number; heal?: () => Promise<unknown> } = {}): void {
  if (pollTimer || process.env.PROMETHEUS_DISABLE_DOTS_POLL === '1') return;
  pollTimer = setInterval(() => { void runDotsPollTick(options.heal).catch(() => undefined); }, options.intervalMs ?? POLL_MS);
  pollTimer.unref?.();
}

export function stopDotsPoller(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  cancelDotsSync();
}
