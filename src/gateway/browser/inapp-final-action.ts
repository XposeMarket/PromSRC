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
 *  - Operation ids: each input carries a fresh op id that the desktop app
 *    accepts at most once. A lost or unreadable reply locks that tab until the
 *    desktop app reports the operation finished (/op-status); a fresh observe
 *    does not unlock it.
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

// --- operations and the per-tab lock ---------------------------------------------------

type PendingOp = { opId: string; since: number; route: string };
const pendingByTab = new Map<string, PendingOp>();

function tabKey(sessionId: string, tabId: string): string {
  return `${resolveSessionId(sessionId)}::${tabId || '-'}`;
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

/** '' = the tab is free. Otherwise the OUTCOME UNKNOWN line (nothing was sent). */
export async function inAppTabLockRefusal(sessionId: string, tabId: string): Promise<string> {
  const key = tabKey(sessionId, tabId);
  const pending = pendingByTab.get(key);
  if (!pending) return '';
  if (await operationFinished(pending.opId)) {
    if (pendingByTab.get(key) === pending) pendingByTab.delete(key);
    return '';
  }
  return finalActionOutcomeLine('unknown', `an earlier ${pending.route} on this tab got no reply and may still be sending input. Nothing new was sent. Wait a few seconds, observe the page, and do not repeat that action until you have checked it.`);
}

export type InAppInputFailure = 'refused' | 'locked' | 'manual' | 'gate' | 'reply' | 'lost';

export class InAppInputError extends Error {
  constructor(message: string, readonly kind: InAppInputFailure, readonly opId: string) {
    super(message);
    this.name = 'InAppInputError';
  }
}

/** Definitive refusals the desktop app reports before any input (see electron/main.js). */
const DEFINITIVE_REFUSAL = /^(target_changed|op_refused|ref_refused):/;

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
 *   locked   - an earlier operation on this tab is still unresolved (nothing sent)
 *   manual   - this peer lacks the capability the action needs (nothing sent)
 *   gate     - beforeSend refused, e.g. the grant could not be reserved (nothing sent)
 *   reply    - the desktop app answered with an error (terminal; input may have happened)
 *   lost     - no usable reply (the tab stays locked until the op is reported finished)
 */
export async function callInAppInput<T = any>(route: string, payload: Record<string, any>, options: InAppInputOptions = {}): Promise<T> {
  const sessionId = resolveSessionId(String(payload.sessionId || ''));
  const tabId = String(options.tabId || payload.tabId || getInHouseSession(sessionId)?.activeTabId || '');
  const locked = await inAppTabLockRefusal(sessionId, tabId);
  if (locked) throw new InAppInputError(locked, 'locked', '');
  const caps = await getInAppFinalActionCapabilities();
  if (options.requireDelivery && !hasInAppDeliveryCapability(caps)) {
    throw new InAppInputError(finalActionOutcomeLine('blocked', 'this desktop app version cannot run approved in-app browser actions safely. Do this step yourself, or update Prometheus. Nothing was sent; the approval was not used.'), 'manual', '');
  }
  const opId = caps.opOnce ? `op_${randomUUID()}` : '';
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
  const key = tabKey(sessionId, tabId);
  const pending: PendingOp = { opId, since: Date.now(), route };
  if (opId) pendingByTab.set(key, pending);
  const finish = () => { if (pendingByTab.get(key) === pending) pendingByTab.delete(key); };
  try {
    const value = await callInHouseBrowser<T>(route, body, options.timeoutMs);
    finish();
    options.onSettled?.(opId, 'done');
    return value;
  } catch (err: any) {
    const message = String(err?.message || err || '');
    if (err?.inHouseTransport === true) {
      // No usable reply: the operation may still be running. Keep the tab locked.
      if (!opId) finish();
      options.onSettled?.(opId, 'ambiguous');
      throw new InAppInputError(message, 'lost', opId);
    }
    finish();
    if (DEFINITIVE_REFUSAL.test(message)) {
      options.onSettled?.(opId, 'refused');
      throw new InAppInputError(message.replace(DEFINITIVE_REFUSAL, '').trim(), 'refused', opId);
    }
    options.onSettled?.(opId, 'ambiguous');
    throw new InAppInputError(message, 'reply', opId);
  }
}

/** One result line for a failed in-app input (verb: "click", "drag", ...). */
export function describeInAppInputFailure(verb: string, err: unknown): string {
  const e = err instanceof InAppInputError ? err : null;
  const message = String((err as any)?.message || err || '');
  if (!e) return `ERROR: In-house browser ${verb} failed: ${message}`;
  if (e.kind === 'locked' || e.kind === 'manual' || e.kind === 'gate') return `ERROR: ${message}`;
  if (e.kind === 'refused') return `ERROR: ${finalActionOutcomeLine('stale', `${message.replace(/\s*Take browser_observe\(action:"snapshot"\) and retry with a ref from it\.?$/, '')} Nothing was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`)}`;
  if (e.kind === 'lost') return `ERROR: ${finalActionOutcomeLine('unknown', `the desktop app did not answer the ${verb} (${message}). It may have been sent. Observe the page before doing anything else; this tab is locked until that ${verb} finishes.`)}`;
  return `ERROR: In-house browser ${verb} failed: ${message}`;
}

// Errors the desktop app raises around a click-and-download (electron/browser-download.cjs, main.js click).
const DOWNLOAD_AFTER_CLICK = /^(Timed out waiting for this tab to finish downloading|Download (cancelled|interrupted)|The download tab closed)/;
const DOWNLOAD_BEFORE_CLICK = /^(Invalid download spool|Download spool unavailable|A download is already pending on this tab|Target element not found|Download tab changed before the click)/;

/** Receipt line for a failed click-and-download: "Click done, no file", nothing sent, or outcome unknown. */
export function describeInAppDownloadFailure(err: unknown): string {
  const message = String((err as any)?.message || err || '');
  if (!(err instanceof InAppInputError)) return `ERROR: No click was sent: ${message}`;
  if (err.kind !== 'reply') return describeInAppInputFailure('download click', err);
  if (DOWNLOAD_AFTER_CLICK.test(message)) return `ERROR: Click done, no file: ${message} Check the page before clicking again.`;
  if (DOWNLOAD_BEFORE_CLICK.test(message)) return `ERROR: ${finalActionOutcomeLine('stale', `${message} No click was sent. Take browser_observe(action:"snapshot") and retry.`)}`;
  return `ERROR: ${finalActionOutcomeLine('unknown', `${message} The click may have happened and no file was saved. Observe the page before clicking again.`)}`;
}

// --- target classification -------------------------------------------------------------

export type InAppTarget = { ref?: unknown; selector?: string; x?: number; y?: number };

type LiveElement = { ref?: unknown; role?: unknown; name?: unknown; isInput?: unknown; selector?: unknown; frame?: unknown; bounds?: { x?: number; y?: number; width?: number; height?: number } };

// Electron's snapshot covers at most 240 main-page controls (native-browser-frames.js).
const MAIN_ELEMENT_LIMIT = 240;

/**
 * Live owner(s) of an unresolved target, from a fresh structured read of the
 * page (no user activation, not published as the session's ref table).
 * null = unreadable. [] = nothing actionable there (an ordinary point).
 */
async function readLiveOwners(sessionId: string, target: InAppTarget): Promise<string[] | null> {
  let read: { elements?: unknown } | null = null;
  try { read = await callInHouseBrowser('snapshot', { sessionId }, 15_000); } catch { return null; }
  const elements = (Array.isArray(read?.elements) ? read!.elements : null) as LiveElement[] | null;
  if (!elements) return null;
  const label = (el: LiveElement) => inAppTargetLabel({ role: String(el.role || ''), name: String(el.name || ''), isInput: el.isInput === true });
  if (target.selector !== undefined) {
    const selector = String(target.selector || '').trim();
    // Only an exact id selector can be tied to a structured element without running page script.
    const owner = /^#[A-Za-z_][\w-]*$/.test(selector) ? elements.find((el) => !el.frame && String(el.selector || '') === selector) : undefined;
    return owner ? [label(owner)] : null;
  }
  const x = Number(target.x);
  const y = Number(target.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const hits = elements.filter((el) => {
    const b = el.bounds;
    return !!b && [b.x, b.y, b.width, b.height].every((v) => typeof v === 'number' && Number.isFinite(v))
      && x >= b.x! && x <= b.x! + b.width! && y >= b.y! && y <= b.y! + b.height!;
  });
  if (hits.length) return hits.map(label);
  // Nothing found under the point: only trust that if the read was complete.
  const mainCount = elements.filter((el) => !el.frame).length;
  return mainCount >= MAIN_ELEMENT_LIMIT ? null : [];
}

function describeTarget(target: InAppTarget): string {
  if (target.selector !== undefined) return `selector ${JSON.stringify(String(target.selector).slice(0, 80))}`;
  return `(${Number(target.x)}, ${Number(target.y)})`;
}

/**
 * Executor-level gate for in-app pointer actions ('' = allowed). Refs must be
 * whole numbers in the rows the caller was shown; selectors and coordinates
 * are classified live by what is there. Protected or unreadable targets are
 * refused before input. Protected targets are always manual in PR A.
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
    if (mode === 'off') continue;
    let labels: string[];
    if (parsed.kind === 'ref') {
      const row = getInAppRefTarget(resolved, parsed.ref);
      if (!row) return finalActionOutcomeLine('stale', `@${parsed.ref} is not in the browser snapshot rows you were shown. Nothing was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`);
      labels = [inAppTargetLabel(row)];
    } else if (target.selector !== undefined || target.x !== undefined || target.y !== undefined) {
      const live = await readLiveOwners(resolved, target);
      if (live === null) {
        return finalActionOutcomeLine('unsupported', `Prometheus could not read what is at ${describeTarget(target)} without running page script, so it cannot tell whether it is a final action. Nothing was sent. Take browser_observe(action:"snapshot") and use a ref from it.`);
      }
      labels = live;
    } else {
      continue;
    }
    const descriptors = (options.descriptors || []).filter((d) => d != null && d !== '');
    for (const label of labels.length ? labels : ['']) {
      const intent = buildUiActionIntent([label, ...descriptors]);
      const cls = classifyFinalActionTarget({ surface: 'browser', toolName, intent });
      if (cls.level !== 'ordinary') return finalActionManualHandoff(label || intent, verb);
    }
  }
  return '';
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
 * a target; browser refs must be whole numbers; an in-app ref must be in the
 * rows the caller was shown; and a protected in-app click or drag is manual
 * only in this version, so no approval is requested for it.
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
  if (!POINTER_OPS.has(op) || !getInHouseSession(resolved)) return '';
  for (const name of BROWSER_REF_ARGS) {
    const parsed = parseStrictRef(args?.[name]);
    if (parsed.kind !== 'ref') continue;
    const row = getInAppRefTarget(resolved, parsed.ref);
    if (!row) return finalActionOutcomeLine('stale', `@${parsed.ref} is not in the browser snapshot rows you were shown, so it cannot be approved. No approval was requested. Take browser_observe(action:"snapshot") and use a ref from it.`);
    const label = inAppTargetLabel(row);
    const cls = classifyFinalActionTarget({ surface: 'browser', toolName: op === 'browser:drag' ? 'browser_drag' : 'browser_click', intent: label });
    if (cls.level !== 'ordinary') return finalActionManualHandoff(label, op === 'browser:drag' ? 'Drag' : 'Press').replace('Nothing was sent.', 'No approval was requested.');
  }
  return '';
}
