import { rememberLivePoint } from './task-live-cursor';
import { reportCuaPoint } from '../cua-pointer';
/**
 * In-app (Electron) browser side of the final-action gate (plan
 * plans/final-action-gate-inapp, PR A: policy plus a minimal refusal boundary).
 *
 * Every in-app input path (the browser_act handlers and composite helpers
 * such as the smoke runner and Teach replay) reaches the desktop app through
 * callInAppInput(), and every pointer action checks its target with
 * inAppTargetRefusal() first, so no helper path skips the gate.
 *
 *  - Capability handshake: the desktop app advertises what its executor
 *    enforces (/capabilities). A peer without the delivery capability gets
 *    manual-only for anything that needs it, never a legacy dispatch. PR A's
 *    desktop app does not advertise `identity`, so protected clicks stay manual.
 *  - Operation ids: each input carries a fresh op id (op_<monotonic ms>-<uuid>)
 *    that the desktop app accepts at most once. One input runs per tab at a
 *    time (the slot is taken synchronously). A lost, unreadable or unknown
 *    reply locks that tab until the desktop app reports the operation finished
 *    (/op-status) AND a snapshot that STARTED after that is returned; an
 *    observe started while the operation may still run does not unlock it.
 *  - Dialog answers (dialog / dialog_text) ride on the op itself, so they are
 *    armed only for an action the gate allowed, only on that tab, and cleared
 *    when that operation ends. Gate refusals never reach the desktop app.
 *  - Unresolved targets (selectors, coordinates) are classified live from a
 *    fresh structured read of the page (no user activation): protected or
 *    unreadable means refused before input. This is live classification, not
 *    identity-bound delivery.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { callInHouseBrowser, getInHouseSession } from './inhouse.js';
import { resolveSessionId } from './extraction.js';
import { shouldUseInHouseBrowser } from './inhouse-sessions.js';
import { getInAppRefTarget, inAppTargetLabel } from './sessions.js';
import {
  buildUiActionIntent,
  classifyFinalActionTarget,
  finalActionManualHandoff,
  finalActionOutcomeLine,
  parseStrictRef,
  resolveFinalActionGateMode,
  strictRefRefusal,
  type FinalActionGateMode,
} from '../final-action-gate.js';
import { finalActionOperation, finalActionScopeError } from '../final-action-approvals.js';

// --- capability handshake -----------------------------------------------------------

export type InAppFinalActionCapabilities = {
  version: number;
  strictRefs: boolean;
  opOnce: boolean;
  opStatus: boolean;
  scopedDialogs: boolean;
  /** Node-identity delivery for protected clicks (PR B). Absent = protected clicks are manual-only. */
  identity: boolean;
};

export const NO_INAPP_CAPABILITIES: InAppFinalActionCapabilities = Object.freeze({
  version: 0, strictRefs: false, opOnce: false, opStatus: false, scopedDialogs: false, identity: false,
});

let capabilityCache: { key: string; at: number; caps: InAppFinalActionCapabilities } | null = null;
const CAPABILITY_TTL_MS = 15_000;

export function parseInAppCapabilities(raw: unknown): InAppFinalActionCapabilities {
  const fa = raw && typeof raw === 'object' ? (raw as { finalAction?: Record<string, unknown> }).finalAction : undefined;
  if (!fa || typeof fa !== 'object') return NO_INAPP_CAPABILITIES;
  const version = typeof fa.version === 'number' && Number.isSafeInteger(fa.version) ? fa.version : 0;
  return {
    version,
    strictRefs: fa.strictRefs === true,
    opOnce: fa.opOnce === true,
    opStatus: fa.opStatus === true,
    scopedDialogs: fa.scopedDialogs === true,
    identity: fa.identity === true,
  };
}

/** What this desktop app's executor enforces. Unreachable or older peer = no capabilities. */
export async function getInAppFinalActionCapabilities(): Promise<InAppFinalActionCapabilities> {
  const key = `${process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL || ''}`;
  const now = Date.now();
  if (capabilityCache && capabilityCache.key === key && now - capabilityCache.at < CAPABILITY_TTL_MS) return capabilityCache.caps;
  let caps = NO_INAPP_CAPABILITIES;
  try {
    caps = parseInAppCapabilities(await callInHouseBrowser('capabilities', {}, 4_000));
  } catch {
    caps = NO_INAPP_CAPABILITIES;
  }
  capabilityCache = { key, at: now, caps };
  return caps;
}

export function resetInAppCapabilityCache(): void {
  capabilityCache = null;
}

/** Delivery capability needed before an approved in-app input may be sent. */
export function hasInAppDeliveryCapability(caps: InAppFinalActionCapabilities): boolean {
  return caps.version >= 1 && caps.strictRefs && caps.opOnce && caps.opStatus;
}

// --- dialog answers scoped to one execution -------------------------------------------

export type InAppDialogAnswer = { accept: boolean; text?: string };
type DialogScope = { answer: InAppDialogAnswer | null; notes: string[]; sent: number };
const dialogScope = new AsyncLocalStorage<DialogScope>();

/** Run one tool execution with its requested dialog answer (attached only to input the gate allowed). */
export function runWithInAppDialogAnswer<T>(answer: InAppDialogAnswer | null, fn: () => Promise<T>): Promise<T> {
  return dialogScope.run({ answer, notes: [], sent: 0 }, fn);
}

/** Notes about the dialog answer for this execution ('' when nothing to say). */
export function inAppDialogScopeNote(): string {
  const scope = dialogScope.getStore();
  return scope ? scope.notes.join('\n') : '';
}

// --- operations and the per-tab slot -----------------------------------------------------

let lastOpSeq = 0;

/**
 * A fresh in-app operation id: op_<monotonic ms>-<uuid>. The desktop app
 * accepts an id once and refuses any id at or below its eviction watermark,
 * so an id it has forgotten can never start again.
 */
export function newInAppOperationId(now = Date.now()): string {
  lastOpSeq = Math.max(Math.floor(now), lastOpSeq + 1);
  return `op_${lastOpSeq}-${randomUUID()}`;
}

/**
 * One input operation per tab at a time. The slot is taken synchronously
 * (before any await), so two concurrent calls can never both pass.
 *   inflight - an operation is running and will report its own outcome
 *   checking - a lost operation's status is being asked right now
 *   lost     - no usable reply: it may still be sending input
 *   ended    - the lost operation is now known to be finished, but nobody has
 *              observed the page since: new input waits for a fresh snapshot
 */
type TabSlot = { state: 'inflight' | 'checking' | 'lost' | 'ended'; opId: string; route: string; since: number; endedSeq?: number };
const tabSlots = new Map<string, TabSlot>();
// Monotonic order of "lost op found finished" vs "a returned snapshot of this tab started".
let observationSeq = 0;
const lastObservedSeq = new Map<string, number>();

function tabKey(sessionId: string, tabId: string): string {
  return `${resolveSessionId(sessionId)}::${tabId || '-'}`;
}

/**
 * Stamp taken right before a snapshot is requested. Only a snapshot that
 * STARTED after a lost operation was reported done can unlock its tab: one
 * that was already running may show the page from before that op finished.
 */
export function beginInAppObservation(): number {
  return ++observationSeq;
}

/** A snapshot whose rows were returned to the agent for this tab (unlocks an ended slot), stamped with its start. */
export function noteInAppObservation(sessionId: string, tabId: string, startedSeq: number): void {
  const key = tabKey(sessionId, tabId);
  if (startedSeq > (lastObservedSeq.get(key) || 0)) lastObservedSeq.set(key, startedSeq);
}

/** Ask the desktop app whether a lost operation can still send input. */
async function operationFinished(opId: string): Promise<boolean> {
  try {
    const status = await callInHouseBrowser<{ state?: string }>('op-status', { opId }, 4_000);
    const state = String(status?.state || '');
    // 'unseen' means the desktop app never started it and has now fenced the id.
    return state === 'done' || state === 'unseen';
  } catch {
    return false;
  }
}

export type InAppInputFailure = 'refused' | 'locked' | 'manual' | 'gate' | 'reply' | 'lost';

export class InAppInputError extends Error {
  constructor(message: string, readonly kind: InAppInputFailure, readonly opId: string) {
    super(message);
    this.name = 'InAppInputError';
  }
}

const lostLine = (route: string) => finalActionOutcomeLine('unknown', `an earlier ${route} on this tab got no reply and may still be sending input. Nothing new was sent. Wait a few seconds, observe the page, and do not repeat that action until you have checked it.`);
const endedLine = (route: string) => finalActionOutcomeLine('stale', `an earlier ${route} on this tab finished without a reply Prometheus could read. Nothing new was sent. Take browser_observe(action:"snapshot") to see what it did before sending more input on this tab.`);
const BUSY_LINE = finalActionOutcomeLine('stale', 'another input on this tab is still running. Nothing new was sent. Wait for it to finish, observe the page, and retry.');

/**
 * Take this tab's input slot or throw a 'locked' InAppInputError (nothing
 * sent). The check-and-take is synchronous; a lost operation is resolved
 * through /op-status while its slot is marked "checking", and the slot is
 * re-read after that await.
 */
async function acquireTabSlot(key: string, route: string): Promise<TabSlot> {
  const slot = tabSlots.get(key);
  if (slot?.state === 'ended' && (lastObservedSeq.get(key) || 0) > (slot.endedSeq || 0)) tabSlots.delete(key);
  const current = tabSlots.get(key);
  if (!current) {
    const mine: TabSlot = { state: 'inflight', opId: '', route, since: Date.now() };
    tabSlots.set(key, mine);
    return mine;
  }
  if (current.state === 'inflight') throw new InAppInputError(BUSY_LINE, 'locked', '');
  if (current.state === 'checking') throw new InAppInputError(lostLine(current.route), 'locked', '');
  if (current.state === 'ended') throw new InAppInputError(endedLine(current.route), 'locked', '');
  // Lost: ask whether it finished. Others see "checking" meanwhile.
  current.state = 'checking';
  const finished = await operationFinished(current.opId);
  if (tabSlots.get(key) !== current) throw new InAppInputError(BUSY_LINE, 'locked', '');
  if (!finished) {
    current.state = 'lost';
    throw new InAppInputError(lostLine(current.route), 'locked', '');
  }
  // Finished, but its effect is unknown: require a snapshot taken after this point.
  current.state = 'ended';
  current.endedSeq = ++observationSeq;
  throw new InAppInputError(endedLine(current.route), 'locked', '');
}

/** '' = the tab is free (diagnostics/regressions; does not take the slot). */
export function inAppTabSlotState(sessionId: string, tabId: string): '' | TabSlot['state'] {
  return tabSlots.get(tabKey(sessionId, tabId))?.state || '';
}

/** Definitive refusals the desktop app reports before any input (see electron/main.js). */
const DEFINITIVE_REFUSAL = /^(target_changed|op_refused|ref_refused):/;
// Route-specific errors electron/main.js throws before any input of that
// operation is dispatched (inputNativeBrowserSurface: the tab left this
// session's registry, e.g. it closed; another key sequence already owns the tab).
const PRE_INPUT_REFUSALS: Record<string, RegExp> = {
  input: /^(Browser tab does not belong to this session\.|Browser tab already has an active input sequence\.)$/,
};

export function isDefinitiveInAppRefusal(route: string, message: string): boolean {
  return DEFINITIVE_REFUSAL.test(message) || !!PRE_INPUT_REFUSALS[route]?.test(message);
}

export type InAppInputOptions = {
  tabId?: string;
  timeoutMs?: number;
  /** Requires the delivery capability (approved input). Missing = manual only, nothing sent. */
  requireDelivery?: boolean;
  /** Called once with the op id right before sending; a non-empty return refuses (nothing sent). */
  beforeSend?: (opId: string) => string;
  /** Called once the outcome is known: done, refused (definitive, terminal), or ambiguous. */
  onSettled?: (opId: string, outcome: 'done' | 'refused' | 'ambiguous') => void;
};

/**
 * Send one input operation to the desktop app. Throws InAppInputError:
 *   refused  - the desktop app refused before any input (terminal)
 *   locked   - another operation on this tab is running, lost, or ended unobserved (nothing sent)
 *   manual   - this peer lacks the capability the action needs (nothing sent)
 *   gate     - beforeSend refused, e.g. the grant could not be reserved (nothing sent)
 *   reply    - the desktop app answered with an error (terminal; input may have happened)
 *   lost     - no usable reply, or an unknown reply envelope (the tab stays locked
 *              until the op is reported finished and the page is observed again)
 */
export async function callInAppInput<T = any>(route: string, payload: Record<string, any>, options: InAppInputOptions = {}): Promise<T> {
  const sessionId = resolveSessionId(String(payload.sessionId || ''));
  const tabId = String(options.tabId || payload.tabId || getInHouseSession(sessionId)?.activeTabId || '');
  const key = tabKey(sessionId, tabId);
  const slot = await acquireTabSlot(key, route);
  const release = () => { if (tabSlots.get(key) === slot) tabSlots.delete(key); };
  let opId = '';
  try {
    const caps = await getInAppFinalActionCapabilities();
    if (options.requireDelivery && !hasInAppDeliveryCapability(caps)) {
      throw new InAppInputError(finalActionOutcomeLine('blocked', 'this desktop app version cannot run approved in-app browser actions safely. Do this step yourself, or update Prometheus. Nothing was sent; the approval was not used.'), 'manual', '');
    }
    opId = caps.opOnce ? newInAppOperationId() : '';
    if (options.beforeSend) {
      const refused = options.beforeSend(opId);
      if (refused) throw new InAppInputError(refused, 'gate', opId);
    }
    const scope = dialogScope.getStore();
    const body: Record<string, any> = { ...payload, sessionId, ...(opId ? { opId } : {}) };
    if (scope?.answer) {
      if (opId && caps.scopedDialogs) body.dialog = scope.answer;
      else if (!scope.notes.length) scope.notes.push('NOTE: dialog/dialog_text were not applied: this desktop app cannot scope a dialog answer to one action. Page dialogs keep their default answer.');
    }
    slot.opId = opId;
    const source = getInHouseSession(sessionId);
    const cursorTarget = tabId && source?.activeTabId === tabId ? tabId + '|' + source.url : '';
    let value: T;
    try {
      value = await callInHouseBrowser<T>(route, body, options.timeoutMs);
    } catch (err: any) {
      const message = String(err?.message || err || '');
      if (err?.inHouseReply !== true) {
        // No usable reply (transport loss, timeout, unreadable or unknown
        // envelope): the operation may still be running. Keep the tab locked.
        if (opId && tabSlots.get(key) === slot) slot.state = 'lost';
        options.onSettled?.(opId, 'ambiguous');
        throw new InAppInputError(message, 'lost', opId);
      }
      if (isDefinitiveInAppRefusal(route, message)) {
        options.onSettled?.(opId, 'refused');
        throw new InAppInputError(message.replace(DEFINITIVE_REFUSAL, '').trim(), 'refused', opId);
      }
      options.onSettled?.(opId, 'ambiguous');
      throw new InAppInputError(message, 'reply', opId);
    }
    options.onSettled?.(opId, 'done');
    const result = value as any;
    if (cursorTarget && result?.cue?.doc && result.ok !== false) reportCuaPoint('browser',cursorTarget+'|'+result.cue.doc,result.cue.x,result.cue.y,sessionId,result.cue.clicked===true);
    if (!result?.cue && (route === 'click' || (route === 'input' && payload.action === 'click')))
      rememberLivePoint(sessionId, cursorTarget, route === 'click' ? value : payload);
    return value;
  } finally {
    if (slot.state !== 'lost') release();
  }
}

/** One result line for a failed in-app input (verb: "click", "drag", ...). */
export function describeInAppInputFailure(verb: string, err: unknown): string {
  const e = err instanceof InAppInputError ? err : null;
  const message = String((err as any)?.message || err || '');
  if (!e) return `ERROR: In-house browser ${verb} failed: ${message}`;
  if (e.kind === 'locked' || e.kind === 'manual' || e.kind === 'gate') return `ERROR: ${message}`;
  if (e.kind === 'refused') return `ERROR: ${finalActionOutcomeLine('stale', `${message.replace(/\s*Take browser_observe\(action:"snapshot"\) and retry with a ref from it\.?$/, '')} Nothing was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`)}`;
  if (e.kind === 'lost') return `ERROR: ${finalActionOutcomeLine('unknown', `the desktop app did not answer the ${verb} (${message}). It may have been sent. Observe the page before doing anything else; this tab is locked until that ${verb} finishes and the page is observed again.`)}`;
  return `ERROR: In-house browser ${verb} failed: ${message}`;
}

// Errors the desktop app raises around a click-and-download (electron/browser-download.cjs, main.js click).
// Only a download item that started and then ended proves the click was sent. A
// timeout or a closed tab can happen before the click, so it is outcome unknown.
const DOWNLOAD_AFTER_CLICK = /^Download (cancelled|interrupted)\./;
const DOWNLOAD_BEFORE_CLICK = /^(Invalid download spool|Download spool unavailable|A download is already pending on this tab|Target element not found|Download tab changed before the click)/;

/** Receipt line for a failed click-and-download: "Click done, no file", nothing sent, or outcome unknown. */
export function describeInAppDownloadFailure(err: unknown): string {
  const message = String((err as any)?.message || err || '');
  if (!(err instanceof InAppInputError)) return `ERROR: No click was sent: ${message}`;
  if (err.kind !== 'reply') return describeInAppInputFailure('download click', err);
  if (DOWNLOAD_AFTER_CLICK.test(message)) return `ERROR: Click done, no file: ${message} Check the page before clicking again.`;
  if (DOWNLOAD_BEFORE_CLICK.test(message)) return `ERROR: ${finalActionOutcomeLine('stale', `${message} No click was sent. Take browser_observe(action:"snapshot") and retry.`)}`;
  return `ERROR: ${finalActionOutcomeLine('unknown', `${message} The click may or may not have been sent, and no file was saved. Observe the page before clicking again.`)}`;
}

// --- target classification -------------------------------------------------------------

export type InAppTarget = { ref?: unknown; selector?: string; x?: number; y?: number };

type LiveElement = { ref?: unknown; role?: unknown; name?: unknown; isInput?: unknown; selector?: unknown; frame?: unknown; bounds?: { x?: number; y?: number; width?: number; height?: number } };
type LiveRead = { elements?: unknown; framesScanned?: unknown; viewportWidth?: unknown; viewportHeight?: unknown };

// Electron's snapshot covers at most 240 main-page controls (native-browser-frames.js).
const MAIN_ELEMENT_LIMIT = 240;

/**
 * Live owner(s) of an unresolved target, from a fresh structured read of the
 * page (no user activation, not published as the session's ref table).
 * labels null = unreadable, [] = nothing actionable there (an ordinary point).
 * outside = the point is not inside the page's viewport (refused: the desktop
 * app would dispatch a different point than the one classified).
 */
async function readLiveOwners(sessionId: string, target: InAppTarget): Promise<{ labels: string[] | null; outside?: boolean; unconfirmed?: boolean }> {
  let read: LiveRead | null = null;
  try { read = await callInHouseBrowser('snapshot', { sessionId }, 15_000); } catch { return { labels: null }; }
  const elements = (Array.isArray(read?.elements) ? read!.elements : null) as LiveElement[] | null;
  if (!elements) return { labels: null };
  const label = (el: LiveElement) => inAppTargetLabel({ role: String(el.role || ''), name: String(el.name || ''), isInput: el.isInput === true });
  if (target.selector !== undefined) {
    const selector = String(target.selector || '').trim();
    // Only an exact id selector can be tied to a structured element without running page script.
    const owner = /^#[A-Za-z_][\w-]*$/.test(selector) ? elements.find((el) => !el.frame && String(el.selector || '') === selector) : undefined;
    return { labels: owner ? [label(owner)] : null };
  }
  const x = Number(target.x);
  const y = Number(target.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { labels: null };
  const vw = Number(read?.viewportWidth);
  const vh = Number(read?.viewportHeight);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return { labels: null };
  if (x < 0 || y < 0 || x >= vw || y >= vh) return { labels: null, outside: true };
  const hits = elements.filter((el) => {
    const b = el.bounds;
    return !!b && [b.x, b.y, b.width, b.height].every((v) => typeof v === 'number' && Number.isFinite(v))
      && x >= b.x! && x <= b.x! + b.width! && y >= b.y! && y <= b.y! + b.height!;
  });
  // Completeness first (before any hit is trusted): the read covers the point
  // only on a main-frame page under its element cap. Any child frame (frame
  // rows, frames scanned) or unconfirmed frame coverage (framesScanned missing
  // or not 0) means a protected control inside an unread or partly read frame
  // could sit under the point, under an ordinary row too. PR A limitation: PR B
  // lifts it with the frame-owner signal.
  const mainCount = elements.filter((el) => !el.frame).length;
  const frameRows = elements.length - mainCount;
  const confirmed = mainCount < MAIN_ELEMENT_LIMIT && frameRows === 0 && read?.framesScanned === 0;
  if (!hits.length) return { labels: confirmed ? [] : null };
  // Hits are still classified (a protected one gets the manual handoff); an
  // unconfirmed read then refuses the ordinary rest as unreadable.
  return { labels: hits.map(label), unconfirmed: !confirmed };
}

function describeTarget(target: InAppTarget): string {
  if (target.selector !== undefined) return `selector ${JSON.stringify(String(target.selector).slice(0, 80))}`;
  return `(${Number(target.x)}, ${Number(target.y)})`;
}

/** '' = an x/y pair the desktop app will dispatch unchanged (finite, not negative). */
function coordinateRefusal(target: InAppTarget): string {
  if (target.x === undefined && target.y === undefined) return '';
  const x = target.x as unknown;
  const y = target.y as unknown;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    return finalActionOutcomeLine('unsupported', `coordinates must be finite, non-negative numbers inside the page (got ${describeTarget(target)}). Nothing was sent. Take a fresh screenshot or snapshot and use a point inside the page, or a ref.`);
  }
  return '';
}

/**
 * Executor-level gate for in-app pointer actions ('' = allowed). Refs must be
 * whole numbers in the rows the caller was shown; selectors and coordinates
 * are classified live by what is there. Coordinates must be finite and inside
 * the viewport, so the point classified is the point dispatched. Protected or
 * unreadable targets are refused before input. Protected targets are always
 * manual in PR A.
 */
export async function inAppTargetRefusal(
  sessionId: string,
  toolName: 'browser_click' | 'browser_drag' | 'browser_click_and_download' | 'browser_vision_click',
  targets: InAppTarget[],
  options: { descriptors?: unknown[]; mode?: FinalActionGateMode } = {},
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  const mode = options.mode || resolveFinalActionGateMode();
  const verb = toolName === 'browser_drag' ? 'Drag' : 'Press';
  for (const target of targets) {
    const parsed = parseStrictRef(target.ref);
    if (parsed.kind === 'invalid') return strictRefRefusal('ref', parsed.raw);
    const badPoint = parsed.kind === 'ref' ? '' : coordinateRefusal(target);
    if (badPoint) return badPoint;
    if (mode === 'off') continue;
    let labels: string[];
    let unconfirmed = false;
    if (parsed.kind === 'ref') {
      const row = getInAppRefTarget(resolved, parsed.ref);
      if (!row) return finalActionOutcomeLine('stale', `@${parsed.ref} is not in the browser snapshot rows you were shown. Nothing was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`);
      labels = [inAppTargetLabel(row)];
    } else if (target.selector !== undefined || target.x !== undefined || target.y !== undefined) {
      const live = await readLiveOwners(resolved, target);
      if (live.outside) {
        return finalActionOutcomeLine('unsupported', `${describeTarget(target)} is outside the page's visible area. Nothing was sent. Take a fresh screenshot or snapshot and use a point inside the page, or a ref.`);
      }
      if (live.labels === null) return unreadableTarget(target);
      labels = live.labels;
      unconfirmed = live.unconfirmed === true;
    } else {
      continue;
    }
    const descriptors = (options.descriptors || []).filter((d) => d != null && d !== '');
    for (const label of labels.length ? labels : ['']) {
      const intent = buildUiActionIntent([label, ...descriptors]);
      const cls = classifyFinalActionTarget({ surface: 'browser', toolName, intent });
      if (cls.level !== 'ordinary') return finalActionManualHandoff(label || intent, verb);
    }
    if (unconfirmed) return unreadableTarget(target);
  }
  return '';
}

function unreadableTarget(target: InAppTarget): string {
  return finalActionOutcomeLine('unsupported', `Prometheus could not read what is at ${describeTarget(target)} with confidence. This is a target verification limit, not a detected form: frames, a capped snapshot or an unreadable target can prevent verification. Nothing was sent. Take browser_observe(action:"snapshot") and use browser_act(action:"click", ref:NUMBER) for a matching control instead of retrying coordinates.`);
}

/**
 * Row authority for in-app refs that are not pointer actions (fill, upload):
 * '' = absent or a ref in the rows the caller was shown; otherwise the refusal.
 */
export function inAppRefRowRefusal(sessionId: string, name: string, ref: unknown): string {
  const parsed = parseStrictRef(ref);
  if (parsed.kind === 'invalid') return strictRefRefusal(name, parsed.raw);
  if (parsed.kind === 'absent') return '';
  if (getInAppRefTarget(resolveSessionId(sessionId), parsed.ref)) return '';
  return finalActionOutcomeLine('stale', `@${parsed.ref} is not in the browser snapshot rows you were shown. Nothing was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`);
}

// --- backend pinning (click-and-download) ------------------------------------------------

/** The one backend a click-and-download is classified and executed on (no fallback). */
export function pinnedDownloadBackend(sessionId: string): 'inapp' | 'playwright' {
  const resolved = resolveSessionId(sessionId);
  return getInHouseSession(resolved) && shouldUseInHouseBrowser(resolved) ? 'inapp' : 'playwright';
}

// --- request_final_action_approval ---------------------------------------------------------

const BROWSER_REF_ARGS = ['ref', 'from_ref', 'to_ref'];
const POINTER_OPS = new Set(['browser:click', 'browser:click_and_download', 'browser:drag']);

/**
 * Checks for request_final_action_approval before any card is shown or any
 * goal-policy grant is issued ('' = proceed). The scope must name a tool and
 * the target its operation needs; browser refs must be whole numbers; for any
 * in-app browser operation every ref must be in the rows the caller was
 * shown; and a protected in-app click or drag is manual only in this version,
 * so no approval is requested for it.
 */
export function finalActionRequestRefusal(sessionId: string, nextToolName: unknown, nextToolArgs: unknown): string {
  const args = nextToolArgs && typeof nextToolArgs === 'object' && !Array.isArray(nextToolArgs) ? (nextToolArgs as Record<string, any>) : undefined;
  const scopeError = finalActionScopeError(nextToolName, args);
  if (scopeError) {
    return finalActionOutcomeLine('unsupported', `${scopeError} An approval must bind the exact next call, e.g. next_tool_name:"browser_click", next_tool_args:{ref:12}. No approval was requested.`);
  }
  const op = finalActionOperation(nextToolName, args);
  if (!op.startsWith('browser:')) return '';
  for (const name of BROWSER_REF_ARGS) {
    const parsed = parseStrictRef(args?.[name]);
    if (parsed.kind === 'invalid') return strictRefRefusal(`next_tool_args.${name}`, parsed.raw).replace('Nothing was sent.', 'No approval was requested.');
  }
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) return '';
  for (const name of BROWSER_REF_ARGS) {
    const parsed = parseStrictRef(args?.[name]);
    if (parsed.kind !== 'ref') continue;
    const row = getInAppRefTarget(resolved, parsed.ref);
    if (!row) return finalActionOutcomeLine('stale', `@${parsed.ref} is not in the browser snapshot rows you were shown, so it cannot be approved. No approval was requested. Take browser_observe(action:"snapshot") and use a ref from it.`);
    if (!POINTER_OPS.has(op)) continue;
    const label = inAppTargetLabel(row);
    const cls = classifyFinalActionTarget({ surface: 'browser', toolName: op === 'browser:drag' ? 'browser_drag' : 'browser_click', intent: label });
    if (cls.level !== 'ordinary') return finalActionManualHandoff(label, op === 'browser:drag' ? 'Drag' : 'Press').replace('Nothing was sent.', 'No approval was requested.');
  }
  return '';
}
