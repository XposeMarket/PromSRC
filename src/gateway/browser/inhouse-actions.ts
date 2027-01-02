/**
 * browser-tools.ts - Browser Automation for Prometheus
 *
 * Strategy: use the Electron in-house browser by default in the desktop app.
 * The Prometheus-owned Chrome/CDP lane and the user's Chrome extension remain
 * available as explicit secondary targets.
 * Background agents, tasks, and team agents get isolated persistent profiles
 * and CDP ports derived from their stable owner identity.
 *
 * Snapshot: DOM-based element scraping (reliable across all Playwright versions).
 * No dependency on deprecated page.accessibility or page.ariaSnapshot APIs.
 */

import { getUserChromeRelay } from '../user-chrome-relay.js';

import { BrowserObserveMode, BrowserPerformanceObserver, markBrowserPerformance } from './types.js';
import { resolveSessionId } from './extraction.js';
import { callInHouseBrowser, getInHouseSession } from './inhouse.js';
import { inHouseOpenProfileOptions, resolveInHouseProfileId, upsertInHouseSession, broadcastInHouseBrowserStatus, recoverInHouseSessionMapping } from './inhouse-sessions.js';
import { resolveBrowserObserveMode, shouldReturnSnapshot, attachShortcutsContext } from './observation.js';
import { boundedBrowserSnapshot, renderInAppSnapshotRows } from './snapshot-format.js';
import { buildBrowserRunJsEnvelopeSource, formatBrowserRunJsEnvelope } from './diagnostics.js';
import { beginBrowserScreenshot, invalidateBrowserScreenshot, isCurrentBrowserScreenshot, setLastBrowserScreenshot, type BrowserVisionScreenshot } from './state.js';
import { isPasteChord, pasteKeyRefusal, PASTE_REFUSAL } from './key-chords.js';
import { buildInAppDispatchExpectation, rememberInAppSnapshotElements } from './sessions.js';
import { callInAppInput, describeInAppDownloadFailure, describeInAppInputFailure, inAppRefRowRefusal, inAppTargetRefusal, noteInAppObservation, beginInAppObservation } from './inapp-final-action.js';
import { ensureBrowserOutputDir, persistBrowserDownload } from './downloads.js';
import { assertCanonicalPathInsideSync } from '../../tools/workspace-boundary.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { burnFinalActionReservation, releaseFinalActionReservation, reserveFinalActionApproval } from '../final-action-approvals.js';
import { finalActionOutcomeLine, parseStrictRef, strictRefRefusal } from '../final-action-gate.js';
import { defaultChromeSigninDeps, maybeAutoSyncChromeSignins, markSynced } from './chrome-signin-sync.js';
import { LOGIN_IMPORT_PROVIDER_DOMAINS, registrableDomain, LOGIN_IMPORT_SIBLING_DOMAINS } from './login-domains';


export async function browserOpenInHouse(
  sessionId: string,
  rawUrl: string,
  options?: { observe?: BrowserObserveMode },
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  let targetUrl = String(rawUrl || '').trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(targetUrl)) targetUrl = `https://${targetUrl}`;
  try {
    const state: any = await callInHouseBrowser('open', { sessionId: resolved, url: targetUrl, ...inHouseOpenProfileOptions(resolved) });
    if (!state || typeof state !== 'object' || !String(state.url || '').trim()) {
      return `ERROR: In-house browser open returned no page state; session=${resolved}.`;
    }
    const inHouse = upsertInHouseSession(resolved, state);
    broadcastInHouseBrowserStatus(resolved, 'browser_open', 'Opened in Prometheus in-house browser.', {
      active: true,
      url: inHouse.url,
      title: inHouse.title,
    });
    // "Always use my Chrome sign-ins" grant: copy this site's Chrome cookies
    // before the snapshot. Off by default; never throws into the open path.
    const sync = await maybeAutoSyncChromeSignins(defaultChromeSigninDeps(), {
      sessionId: resolved,
      profileId: inHouse.profileId,
      url: String(inHouse.url || targetUrl),
    }).catch(() => null);
    const syncNote = sync?.synced && sync.imported > 0 ? `Chrome sign-ins synced for ${sync.domain} (${sync.imported} cookies).` : '';
    // A slow page is not a failure: Electron returns after its load budget
    // with a note and the page keeps loading.
    const loadNote = String(state.operationNote || '').trim();
    const notes = [syncNote, loadNote].filter(Boolean).join('\n');
    const observeMode = options?.observe || resolveBrowserObserveMode('browser_open');
    if (shouldReturnSnapshot(observeMode)) {
      const snapshot = await browserSnapshotInHouse(resolved);
      return notes ? `${notes}\n${snapshot}` : snapshot;
    }
    return `Browser opened in Prometheus in-house browser.${notes ? `\n${notes}` : ''}\nPage: ${inHouse.title || inHouse.url}\nURL: ${inHouse.url}`;
  } catch (err: any) {
    return `ERROR: In-house browser open failed: ${err.message}`;
  }
}

/** Moves this session to the tab its last reply came from, only if Electron names it as this session's active tab. */
async function followInHouseTabSwitch(sessionId: string, fromTabId: string, toTabId: string): Promise<boolean> {
  if (!fromTabId || !toTabId || fromTabId === toTabId) return false;
  const live: any = await callInHouseBrowser('state', { sessionId }).catch(() => null);
  if (live?.sessionId !== sessionId || live.attached !== true || live.activeTabId !== toTabId) return false;
  const current = getInHouseSession(sessionId);
  // Someone moved it meanwhile, or it is another profile: leave it alone.
  if (!current || current.activeTabId !== fromTabId || (live.profile && live.profile !== current.profileId)) return false;
  upsertInHouseSession(sessionId, live);
  return true;
}

/**
 * In-app snapshot. publish (default true) = this text is returned to the agent:
 * its rows become the refs the agent may act on, and it counts as observing
 * the tab. publish:false is an internal read (e.g. scroll-collect, which
 * returns only deltas): it never widens or replaces the published rows.
 */
export async function browserSnapshotInHouse(sessionId: string, options: { publish?: boolean; followed?: boolean } = {}): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  // Recovery first: a session with no gateway mapping (e.g. after a restart) takes
  // Electron's tab during recovery. The origin is pinned AFTER recovery and BEFORE the
  // snapshot request is sent, so freshness never follows whichever tab is active later.
  const recovery = await recoverInHouseSessionMapping(resolved);
  if (recovery?.error) return recovery.error;
  if (!getInHouseSession(resolved)) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const originTabId = String(getInHouseSession(resolved)?.activeTabId || '').trim();
  const publish = options.publish !== false;
  try {
    // Stamped at the START: a snapshot already running when a lost op was
    // reported done may show the page from before it ended (no unlock).
    const startedSeq = beginInAppObservation();
    const result: any = await callInHouseBrowser('snapshot', { sessionId: resolved });
    if (typeof result?.snapshot !== 'string' || !result.snapshot.trim()) {
      return `ERROR: In-house browser snapshot returned no observation evidence; session=${resolved}. Retry browser_observe(action:"snapshot") once the page is ready.`;
    }
    // Electron names the exact view that captured this reply (result.tabId). Reject
    // BEFORE any upsert, remember, cache write or return unless BOTH hold: the reply is
    // from the pinned origin, and the session is still on that origin at reply time.
    // A missing, unknown, mismatched or switched-during-request reply touches nothing.
    const replyTabId = String(result?.tabId || '').trim();
    const activeAtReply = String(getInHouseSession(resolved)?.activeTabId || '').trim();
    if (!originTabId || replyTabId !== originTabId || activeAtReply !== originTabId) {
      // The page itself can switch tabs (a sign-in popup opened or closed) without the gateway
      // hearing of it. This reply stays rejected; a new snapshot is taken of the tab Electron confirms.
      if (!options.followed && activeAtReply === originTabId && await followInHouseTabSwitch(resolved, originTabId, replyTabId)) {
        return browserSnapshotInHouse(resolved, { ...options, followed: true });
      }
      return `ERROR: In-house browser snapshot is not from the active tab (origin=${originTabId || 'unknown'}, reply=${replyTabId || 'unknown'}, active=${activeAtReply || 'unknown'}); nothing was published. Retry browser_observe(action:"snapshot").`;
    }
    const inHouse = upsertInHouseSession(resolved, result);

    // Authority = the complete rows this result shows: rendered from Electron's
    // structured elements and bounded by whole rows. A ref that did not fit is
    // not remembered, so it can neither act nor request approval. Without
    // structured elements nothing is actionable (fail closed).
    const rendered = Array.isArray(result.elements)
      ? renderInAppSnapshotRows(result)
      : { text: boundedBrowserSnapshot(result.snapshot.trim()), elements: [] };
    if (publish) {
      rememberInAppSnapshotElements(resolved, { tabId: originTabId, url: String(result.url || ''), elements: rendered.elements });
      // Credit the pinned origin tab only: the reply was verified to be from it and the session was on it at reply time.
      noteInAppObservation(resolved, originTabId, startedSeq);
      inHouse.lastSnapshot = rendered.text;
      inHouse.lastSnapshotAt = Date.now();
    }
    const snapshot = rendered.text;
    broadcastInHouseBrowserStatus(resolved, 'browser_snapshot', 'Snapshot captured from Prometheus in-house browser.', {
      active: true,
      url: inHouse.url,
      title: inHouse.title,
    });
    return attachShortcutsContext(snapshot, inHouse.url, resolved);
  } catch (err: any) {
    return `ERROR: In-house browser snapshot failed: ${err.message}`;
  }
}

// Only observation modes wait for a paint/DOM quiet signal. This is a bounded
// best-effort readiness hint, NOT proof that the click reached an event listener.
export async function waitForInHouseClickReadiness(sessionId: string): Promise<string> {
  const script = `new Promise(resolve => {
    let finished = false;
    let timeout;
    let quiet;
    let observer;
    const done = reason => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout); clearTimeout(quiet); observer?.disconnect(); resolve(reason);
    };
    timeout = setTimeout(() => done('timeout'), 180);
    if (document.visibilityState !== 'visible') return done('hidden_unverified');
    try {
      observer = new MutationObserver(() => {
        clearTimeout(quiet);
        quiet = setTimeout(() => done('dom_quiet'), 45);
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      requestAnimationFrame(() => { if (!finished) { clearTimeout(quiet); quiet = setTimeout(() => done('frame_quiet'), 45); } });
    } catch { done('unavailable'); }
  })`;
  try {
    const result: any = await callInHouseBrowser('run-js', { sessionId, code: script });
    return typeof result === 'string' ? result : String(result?.result || result?.value || 'unavailable');
  } catch { return 'unavailable'; }
}


export async function browserClickInHouse(
  sessionId: string,
  target: number | { ref?: number; element?: string; selector?: string },
  options?: { observe?: BrowserObserveMode; onPerformanceStage?: BrowserPerformanceObserver; button?: 'left' | 'right'; snapshotGeneration?: number },
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  const inHouse = getInHouseSession(resolved);
  if (!inHouse) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  // Refs are whole numbers (never coerced or floored); a bad one is refused.
  const parsedRef = parseStrictRef(typeof target === 'object' && target !== null ? target.ref : target);
  if (parsedRef.kind === 'invalid') return `ERROR: ${strictRefRefusal('ref', parsedRef.raw)}`;
  const hasRef = parsedRef.kind === 'ref';
  const requestedRef = parsedRef.kind === 'ref' ? parsedRef.ref : 0;
  // A ref wins over a selector: the ref is the target the final-action gate checked.
  const requestedSelector = !hasRef && typeof target === 'object' && target !== null ? String(target.selector || '').trim() : '';
  if (!requestedSelector && !hasRef) {
    return 'ERROR: In-house browser click currently requires ref or selector.';
  }
  // Same gate for every caller (handler, smoke runner, Teach replay): a
  // protected or unreadable target is refused here, before any input.
  const refused = await inAppTargetRefusal(resolved, 'browser_click', [hasRef ? { ref: requestedRef } : { selector: requestedSelector }],
    { descriptors: typeof target === 'object' && target !== null ? [target.element, requestedSelector] : [] });
  if (refused) return `ERROR: ${refused}`;
  const bound = buildInAppDispatchExpectation(resolved, hasRef ? [requestedRef] : [], options?.snapshotGeneration);
  if (bound.error) return `ERROR: STALE (observe again): Click refused: ${bound.error}. No click was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`;
  const startedAt = performance.now();
  let nativeRpcMs = 0;
  let readinessMs = 0;
  let observationMs = 0;
  let settledBy = 'not_requested';
  const observeMode = options?.observe || resolveBrowserObserveMode('browser_click');
  const record = () => markBrowserPerformance(options?.onPerformanceStage, 'click_timing', {
    nativeRpcMs: Math.round(nativeRpcMs * 10) / 10,
    readinessMs: Math.round(readinessMs * 10) / 10,
    observationMs: Math.round(observationMs * 10) / 10,
    totalMs: Math.round((performance.now() - startedAt) * 10) / 10,
    observeMode, settledBy,
  });
  const right = options?.button === 'right';
  const verb = right ? 'Right-clicked' : 'Clicked';
  try {
    // Only the target actually used is sent (never a 0/"" sentinel for the other).
    const clicked: any = await callInAppInput('click', { sessionId: resolved, ...(hasRef ? { ref: requestedRef } : { selector: requestedSelector }), ...(right ? { button: 'right' } : {}), ...(bound.expect ? { expect: bound.expect } : {}) });
    nativeRpcMs = performance.now() - startedAt;
    const clickNote = clicked?.warning ? `\nWARNING: ${clicked.warning}` : '';
    if (shouldReturnSnapshot(observeMode)) {
      const readinessStartedAt = performance.now();
      settledBy = await waitForInHouseClickReadiness(resolved);
      readinessMs = performance.now() - readinessStartedAt;
      const observationStartedAt = performance.now();
      const snapshot = await browserSnapshotInHouse(resolved);
      observationMs = performance.now() - observationStartedAt;
      record();
      if (snapshot.startsWith('ERROR')) return `ERROR: Click action completed, but its observation failed. Do not repeat the click; retry browser_observe.\n${snapshot}`;
      return `${verb} ${requestedSelector || `@${requestedRef}`} (${clicked?.role || 'element'}: "${clicked?.name || ''}")${clickNote}\n\n${snapshot}`;
    }
    // compact/delta/screenshot have no inline observation in this native handler.
    // Never charge them for readiness or imply they verified the resulting page.
    broadcastInHouseBrowserStatus(resolved, 'browser_click', `${verb} ${requestedSelector || `@${requestedRef}`} in Prometheus in-house browser.`, {
      active: true,
    });
    record();
    return `${verb} ${requestedSelector || `@${requestedRef}`} (${clicked?.role || 'element'}: "${clicked?.name || ''}").${clickNote}`;
  } catch (err: any) {
    markBrowserPerformance(options?.onPerformanceStage, 'click_error_timing', { totalMs: Math.round(performance.now() - startedAt), observeMode });
    return describeInAppInputFailure('click', err);
  }
}

export async function browserFillInHouse(
  sessionId: string,
  target: number | { ref?: number; element?: string; selector?: string },
  text: string,
  options?: { observe?: BrowserObserveMode },
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  const inHouse = getInHouseSession(resolved);
  if (!inHouse) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const parsedRef = parseStrictRef(typeof target === 'object' && target !== null ? target.ref : target);
  if (parsedRef.kind === 'invalid') return `ERROR: ${strictRefRefusal('ref', parsedRef.raw)}`;
  const requestedRef = parsedRef.kind === 'ref' ? parsedRef.ref : 0;
  // A ref wins over a selector (as for clicks), and only the target used is sent.
  const requestedSelector = !requestedRef && typeof target === 'object' && target !== null ? String(target.selector || '').trim() : '';
  if (!requestedSelector && !requestedRef) {
    return 'ERROR: In-house browser fill currently requires ref or selector.';
  }
  // Ref authority: only a ref in the snapshot rows the caller was shown.
  const unshown = requestedRef ? inAppRefRowRefusal(resolved, 'ref', requestedRef) : '';
  if (unshown) return `ERROR: ${unshown}`;
  try {
    const filled: any = await callInAppInput('fill', { sessionId: resolved, ...(requestedRef ? { ref: requestedRef } : { selector: requestedSelector }), text: String(text || '') });
    const summary = describeInHouseFill(requestedSelector || `@${requestedRef}`, filled, String(text || ''));
    const observeMode = options?.observe || resolveBrowserObserveMode('browser_fill');
    if (shouldReturnSnapshot(observeMode)) {
      const snapshot = await browserSnapshotInHouse(resolved);
      if (snapshot.startsWith('ERROR')) return `ERROR: Fill action completed, but its observation failed. Do not repeat the fill; retry browser_observe.\n${snapshot}`;
      return `${summary}\n\n${snapshot}`;
    }
    broadcastInHouseBrowserStatus(resolved, 'browser_fill', `Filled ${requestedSelector || `@${requestedRef}`} in Prometheus in-house browser.`, {
      active: true,
    });
    return summary;
  } catch (err: any) {
    return describeInAppInputFailure('fill', err);
  }
}

/**
 * File upload into an in-app file input. Same input path as other actions
 * (op id, per-tab slot), and a ref must be in the rows the caller was shown.
 */
export async function browserUploadFileInHouse(sessionId: string, target: { ref?: unknown; selector?: string }, filePaths: string[]): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const parsed = parseStrictRef(target.ref);
  if (parsed.kind === 'invalid') return `ERROR: ${strictRefRefusal('ref', parsed.raw)}`;
  const unshown = parsed.kind === 'ref' ? inAppRefRowRefusal(resolved, 'ref', parsed.ref) : '';
  if (unshown) return `ERROR: ${unshown}`;
  const selector = parsed.kind === 'ref' ? '' : String(target.selector || '').trim();
  try {
    const result = await callInAppInput<{ count: number; names: string[] }>('upload-file', {
      sessionId: resolved, ...(parsed.kind === 'ref' ? { ref: parsed.ref } : selector ? { selector } : {}), file_paths: filePaths,
    });
    return `Selected ${result.count} file(s): ${result.names.join(', ')}. Check the page to confirm processing; nothing was published.`;
  } catch (err: any) {
    return describeInAppInputFailure('upload', err);
  }
}

/**
 * Result line for an in-app fill. Electron reads every fill back: a <select>
 * or date/range field reports the value it actually holds, and a fill that
 * did not take arrives as an error instead of a false "Filled".
 */
export function describeInHouseFill(target: string, filled: any, text: string): string {
  const head = `Filled ${target} (${filled?.role || 'element'}: "${filled?.name || ''}") with "${text.slice(0, 50)}".`;
  const notes: string[] = [];
  const shown = String(filled?.value ?? '');
  if (filled?.method === 'native' && shown && shown !== text) notes.push(`The field now shows "${shown.slice(0, 80)}".`);
  if (filled?.warning) notes.push(`NOTE: ${filled.warning}`);
  else if (filled?.verified === false) notes.push('NOTE: Could not confirm the field value afterwards; check it with a snapshot.');
  return notes.length ? `${head} ${notes.join(' ')}` : head;
}

export type BrowserKeyOptions = {
  observe?: BrowserObserveMode;
  hold_ms?: number;
  keys?: string[];
  sequence?: Array<{ key?: string; keys?: string[]; hold_ms?: number; wait_ms?: number }>;
  tab_id?: string;
  /** Approved key press (in-app): reserved for one operation id, never spent on a refusal. */
  approval?: { approvalId: string; toolName: string; toolArgs: Record<string, any> };
};

const CHORD_MODIFIER_KEY = /^(control|ctrl|meta|cmd|alt)$/i;
const SUBMIT_OR_EDIT_KEY = /^(enter|return|space|spacebar|delete|del|backspace)$/i;
const PRINTABLE_KEY = /^(key[a-z]|digit[0-9]|[a-z0-9])$/i;

/**
 * Why a chord is refused ('' = allowed). Letters and digits are shortcuts only
 * with Control, Alt or Meta held (Ctrl+A, Ctrl+Shift+K); without one they
 * would be typing, which is browser_act(action:"type"). Submit and edit keys
 * stay out of chords so the final-action approval check (which reads the
 * top-level key) always sees them.
 */
export function nativeChordRefusal(keys: string[]): string {
  const names = keys.map((k) => String(k || '').trim());
  if (names.some((k) => SUBMIT_OR_EDIT_KEY.test(k))) return 'Enter, Space, Delete and Backspace cannot be part of a chord or sequence; send them as key so the final-action check sees them.';
  // Paste would put the user's own clipboard into the page (prompt-injection leak).
  if (isPasteChord(names)) return PASTE_REFUSAL;
  if (names.some((k) => PRINTABLE_KEY.test(k)) && !names.some((k) => CHORD_MODIFIER_KEY.test(k))) return 'a letter or digit in a chord needs Control, Alt or Meta with it (Ctrl+A, Ctrl+Shift+K); type text with browser_act(action:"type").';
  return '';
}

export function validatedNativeKeyOptions(options?: BrowserKeyOptions): Record<string, unknown> | string {
  if (!options) return {};
  const payload: Record<string, unknown> = {};
  if (options.hold_ms !== undefined) {
    if (!Number.isInteger(options.hold_ms) || options.hold_ms < 0 || options.hold_ms > 5000) return 'hold_ms must be an integer between 0 and 5000.';
    payload.holdMs = options.hold_ms;
  }
  if (options.keys !== undefined) {
    if (!Array.isArray(options.keys) || options.keys.length < 1 || options.keys.length > 4 || options.keys.some(k => typeof k !== 'string' || !k.trim())) return 'keys must contain 1�4 nonempty key names.';
    const refused = nativeChordRefusal(options.keys);
    if (refused) return `keys: ${refused}`;
    payload.keys = options.keys;
  }
  if (options.sequence !== undefined) {
    if (!Array.isArray(options.sequence) || options.sequence.length < 1 || options.sequence.length > 32) return 'sequence must contain 1�32 steps.';
    let duration = Number(options.hold_ms || 0);
    const steps: Array<Record<string, unknown>> = [];
    for (const step of options.sequence) {
      if (!step || typeof step !== 'object') return 'sequence steps must be objects.';
      const keys = step.keys;
      if (keys !== undefined && (!Array.isArray(keys) || keys.length < 1 || keys.length > 4 || keys.some(k => typeof k !== 'string' || !k.trim()))) return 'sequence step keys must contain 1�4 nonempty key names.';
      if (step.key !== undefined && (typeof step.key !== 'string' || !step.key.trim())) return 'sequence step key must be a nonempty string.';
      // The final-action approval gate inspects the top-level key, so submit and
      // edit keys stay out of sequences (nativeChordRefusal).
      const stepRefused = nativeChordRefusal([...(step.key === undefined ? [] : [String(step.key)]), ...(keys || [])]);
      if (stepRefused) return `sequence: ${stepRefused}`;
      if (keys === undefined && step.key === undefined && step.wait_ms === undefined) return 'sequence step needs key, keys, or wait_ms.';
      if (step.hold_ms !== undefined && (!Number.isInteger(step.hold_ms) || step.hold_ms < 0 || step.hold_ms > 5000)) return 'sequence hold_ms must be an integer between 0 and 5000.';
      if (step.wait_ms !== undefined && (!Number.isInteger(step.wait_ms) || step.wait_ms < 0 || step.wait_ms > 5000)) return 'sequence wait_ms must be an integer between 0 and 5000.';
      duration += Number(step.hold_ms || 0) + Number(step.wait_ms || 0);
      steps.push({ ...(step.key === undefined ? {} : { key: step.key }), ...(keys === undefined ? {} : { keys }), ...(step.hold_ms === undefined ? {} : { holdMs: step.hold_ms }), ...(step.wait_ms === undefined ? {} : { waitMs: step.wait_ms }) });
    }
    if (duration > 10000) return 'sequence total requested duration must not exceed 10000ms.';
    payload.sequence = steps;
  }
  return payload;
}

export async function browserPressKeyInHouse(sessionId: string, key: string, options?: BrowserKeyOptions): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  const session = getInHouseSession(resolved);
  if (!session) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const pasteRefused = pasteKeyRefusal(key);
  if (pasteRefused) return `ERROR: key: ${pasteRefused} No input sent.`;
  const extra = validatedNativeKeyOptions(options);
  if (typeof extra === 'string') return `ERROR: ${extra} No input sent.`;
  if (options?.tab_id !== undefined && (!options.tab_id || options.tab_id !== session.activeTabId)) return 'ERROR: tab_id must match the active in-house tab; no input sent.';
  // An approved key press: the grant is reserved for this one operation id
  // (the desktop app accepts it once), released only on a definitive refusal
  // before input, and burned on dispatch, a lost reply or an ambiguous end.
  const approval = options?.approval;
  const spent = { burned: false };
  const grantOptions = approval ? {
    requireDelivery: true,
    beforeSend: (opId: string) => {
      if (!opId) return finalActionOutcomeLine('blocked', 'this desktop app cannot run approved actions safely. Do this step yourself, or update Prometheus. Nothing was sent; the approval was not used.');
      const reserved = reserveFinalActionApproval({ sessionId: resolved, approvalId: approval.approvalId, toolName: approval.toolName, toolArgs: approval.toolArgs, opId });
      return reserved.ok ? '' : finalActionOutcomeLine('needs_approval', `${reserved.message} Nothing was sent.`);
    },
    onSettled: (opId: string, outcome: 'done' | 'refused' | 'ambiguous') => {
      if (outcome === 'refused') releaseFinalActionReservation(approval.approvalId, opId);
      else spent.burned = burnFinalActionReservation(approval.approvalId, opId);
    },
  } : {};
  try {
    await callInAppInput('input', { sessionId: resolved, tabId: session.activeTabId, action: 'key', key, ...extra }, { tabId: session.activeTabId, ...grantOptions });
    const observeMode = options?.observe || resolveBrowserObserveMode('browser_press_key');
    if (shouldReturnSnapshot(observeMode)) return await browserSnapshotInHouse(resolved);
    const actionLabel = options?.sequence ? 'Input sequence acknowledged' : options?.keys ? 'Key chord acknowledged' : `Key "${key}" acknowledged`;
    broadcastInHouseBrowserStatus(resolved, 'browser_press_key', `${actionLabel} in Prometheus in-house browser.`, { active: true });
    return `${actionLabel} in Prometheus in-house browser (delivery not verified).`;
  } catch (err: any) {
    const line = describeInAppInputFailure('key press', err);
    return spent.burned ? `${line} The approval was used up.` : line;
  }
}

/**
 * Click-and-download in the in-app browser: gated like a click, by ref only.
 * The ref is validated and the target checked before any directory, spool or
 * download waiter exists. The receipt says "File saved" or "Click done, no
 * file", never a guess.
 */
export async function browserClickAndDownloadInHouse(
  sessionId: string,
  ref: unknown,
  options: { timeout_ms?: number; filename_hint?: string; output_dir?: string; snapshotGeneration?: number } = {},
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const parsed = parseStrictRef(ref);
  if (parsed.kind !== 'ref') return `ERROR: ${strictRefRefusal('ref', parsed.kind === 'invalid' ? parsed.raw : ref)}`;
  const refused = await inAppTargetRefusal(resolved, 'browser_click_and_download', [{ ref: parsed.ref }]);
  if (refused) return `ERROR: ${refused}`;
  const bound = buildInAppDispatchExpectation(resolved, [parsed.ref], options.snapshotGeneration);
  if (bound.error) return `ERROR: STALE (observe again): Click refused: ${bound.error}. No click was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`;
  let spool = '';
  let clicked = false;
  try {
    const { workspaceRoot, absDir } = ensureBrowserOutputDir(options.output_dir);
    assertCanonicalPathInsideSync(workspaceRoot, absDir, 'Download directory');
    const timeoutMs = Math.min(120000, Math.max(1000, Number(options.timeout_ms) || 15000));
    spool = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-download-'));
    const result = await callInAppInput<{ filename: string }>('click-download', {
      sessionId: resolved, ref: parsed.ref, spool: path.basename(spool), timeoutMs, ...(bound.expect ? { expect: bound.expect } : {}),
    }, { timeoutMs: timeoutMs + 5000 });
    clicked = true;
    const saved = await persistBrowserDownload(resolved, {
      suggestedFilename: () => result.filename,
      saveAs: async (dest: string) => {
        assertCanonicalPathInsideSync(workspaceRoot, dest, 'Download file');
        if (path.resolve(path.dirname(dest)) !== absDir) throw new Error('Invalid download filename.');
        await fs.promises.copyFile(path.join(spool, 'payload'), dest, fs.constants.COPYFILE_EXCL);
      },
    }, options);
    return `File saved: ${saved.relPath} (${saved.sizeBytes} bytes) from the click on @${parsed.ref}.`;
  } catch (err: any) {
    if (clicked) return `ERROR: Click done, no file: the download could not be saved (${err?.message || err}).`;
    return describeInAppDownloadFailure(err);
  } finally {
    if (spool) await fs.promises.rm(spool, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export type InHouseDragEnd = { ref?: number; selector?: string; x?: number; y?: number };

function dragEndPayload(end: InHouseDragEnd, label: string): InHouseDragEnd | string {
  const parsed = parseStrictRef(end.ref);
  if (parsed.kind === 'invalid') return strictRefRefusal(label === 'start' ? 'from_ref' : 'to_ref', parsed.raw);
  if (parsed.kind === 'ref') return { ref: parsed.ref };
  if (end.selector) return { selector: String(end.selector) };
  // Whole pixels, as the desktop app dispatches them, so the point the gate
  // classifies is the point that is pressed (negative or off-page points are refused by the gate).
  if (Number.isFinite(Number(end.x)) && Number.isFinite(Number(end.y)) && end.x !== undefined && end.y !== undefined) return { x: Math.round(Number(end.x)), y: Math.round(Number(end.y)) };
  return `the drag ${label} needs a ref (from_ref/to_ref) or x and y (from_x/from_y, to_x/to_y).`;
}

/**
 * Drag in the in-app browser: a trusted press, moves and release. HTML5
 * drag-and-drop (draggable="true") is completed through CDP, and the result
 * says whether the page accepted the drop.
 */
export async function browserDragInHouse(
  sessionId: string,
  from: InHouseDragEnd,
  to: InHouseDragEnd,
  options: { steps?: number; observe?: BrowserObserveMode; snapshotGeneration?: number } = {},
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const start = dragEndPayload(from, 'start');
  const end = dragEndPayload(to, 'end');
  for (const bad of [start, end]) if (typeof bad === 'string') return bad.startsWith('UNSUPPORTED FORM:') ? `ERROR: ${bad}` : `ERROR: ${bad} No input sent.`;
  if (typeof start === 'string' || typeof end === 'string') return 'ERROR: invalid drag ends. No input sent.';
  // Either end protected (or unreadable when given as a selector/point) = no input at all.
  const refused = await inAppTargetRefusal(resolved, 'browser_drag', [start, end]);
  if (refused) return `ERROR: ${refused}`;
  const bound = buildInAppDispatchExpectation(resolved, [start.ref, end.ref], options.snapshotGeneration);
  if (bound.error) return `ERROR: STALE (observe again): Drag refused: ${bound.error}. No input sent. Take browser_observe(action:"snapshot") and retry with refs from it.`;
  try {
    const steps = options.steps === undefined ? undefined : Math.max(2, Math.min(80, Math.floor(Number(options.steps) || 12)));
    const result: any = await callInAppInput('drag', { sessionId: resolved, from: start, to: end, ...(steps ? { steps } : {}), ...(bound.expect ? { expect: bound.expect } : {}) });
    const label = (p: any) => String(p?.label || (p ? `(${p.x}, ${p.y})` : '?'));
    const how = result?.method === 'html5'
      ? (result?.dropped ? 'HTML5 drag-and-drop; the page accepted the drop' : 'HTML5 drag-and-drop')
      : `pointer drag${result?.moves ? `, ${result.moves} moves` : ''}`;
    const head = `Dragged from ${label(result?.from)} to ${label(result?.to)} (${how}).`;
    const note = result?.warning ? `\nWARNING: ${result.warning}` : '';
    broadcastInHouseBrowserStatus(resolved, 'browser_drag', head, { active: true });
    const observeMode = options.observe || resolveBrowserObserveMode('browser_drag');
    if (shouldReturnSnapshot(observeMode)) return `${head}${note}\n\n${await browserSnapshotInHouse(resolved)}`;
    return `${head}${note}`;
  } catch (err: any) {
    return describeInAppInputFailure('drag', err);
  }
}

/**
 * Page size, phone emulation and zoom for the session's in-app tab. With no
 * width/height/mobile/zoom/reset it only reports the current size.
 */
export async function browserViewportInHouse(
  sessionId: string,
  args: { width?: number; height?: number; mobile?: boolean; zoom?: number; reset?: boolean } = {},
): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  const payload: Record<string, unknown> = { sessionId: resolved };
  for (const key of ['width', 'height', 'zoom'] as const) {
    if (args[key] === undefined || args[key] === null) continue;
    const n = Number(args[key]);
    if (!Number.isFinite(n)) return `ERROR: ${key} must be a number.`;
    payload[key] = n;
  }
  if (typeof args.mobile === 'boolean') payload.mobile = args.mobile;
  if (args.reset === true) payload.reset = true;
  try {
    const result: any = await callInHouseBrowser('viewport', payload);
    const changed = Object.keys(payload).length > 1;
    const summary = String(result?.summary || '').trim() || 'Viewport updated.';
    if (changed) broadcastInHouseBrowserStatus(resolved, 'browser_viewport', summary, { active: true });
    return `${changed ? 'Viewport set. ' : ''}${summary}`;
  } catch (err: any) {
    return `ERROR: In-house browser viewport failed: ${err.message}`;
  }
}

export async function browserTypeInHouse(sessionId: string, text: string, options?: { observe?: BrowserObserveMode }): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  try {
    await callInAppInput('input', { sessionId: resolved, action: 'text', text: String(text || '') });
    const observeMode = options?.observe || resolveBrowserObserveMode('browser_type');
    if (shouldReturnSnapshot(observeMode)) return await browserSnapshotInHouse(resolved);
    broadcastInHouseBrowserStatus(resolved, 'browser_type', `Typed ${String(text || '').length} chars in Prometheus in-house browser.`, { active: true });
    return `Typed ${String(text || '').length} chars in Prometheus in-house browser.`;
  } catch (err: any) {
    return `ERROR: In-house browser type failed: ${err.message}`;
  }
}

export async function browserRunJsInHouse(sessionId: string, code: string): Promise<string> {
  const resolved = resolveSessionId(sessionId);
  const inHouse = getInHouseSession(resolved);
  if (!inHouse) return 'ERROR: No in-house browser session. Use browser_session(action:"open", target:"inhouse") first.';
  if (!String(code || '').trim()) return 'ERROR: code parameter is required.';
  try {
    // User scripts may await network work: give them 25 s on the page, and the
    // RPC a little longer so a busy page is reported as such.
    const result = await callInHouseBrowser('run-js', { sessionId: resolved, code: buildBrowserRunJsEnvelopeSource(code), timeoutMs: 25_000 }, 32_000);
    broadcastInHouseBrowserStatus(resolved, 'browser_run_js', 'Ran JavaScript in Prometheus in-house browser.', { active: true });
    return formatBrowserRunJsEnvelope(result);
  } catch (err: any) {
    return `ERROR: In-house browser run-js failed: ${err.message}`;
  }
}

// Electron can change tabs before the gateway receives the renderer update.
// Check the session-specific target, never the globally presented view.
export async function matchesInHouseScreenshotTarget(sessionId: string, captureId: number): Promise<boolean> {
  if (!isCurrentBrowserScreenshot(sessionId, captureId)) return false;
  const live = await callInHouseBrowser('state', { sessionId }).catch(() => null);
  if (!isCurrentBrowserScreenshot(sessionId, captureId)) return false;
  const current = getInHouseSession(sessionId);
  if (current && live?.attached && live.sessionId === sessionId && live.activeTabId === current.activeTabId
    && live.url === current.url && (!live.profile || live.profile === current.profileId)) return true;
  invalidateBrowserScreenshot(sessionId);
  return false;
}

export async function browserVisionScreenshotInHouse(sessionId: string): Promise<BrowserVisionScreenshot | null> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) {
    invalidateBrowserScreenshot(resolved);
    const recovery = await recoverInHouseSessionMapping(resolved);
    if (recovery?.error) return null;
  }
  const origin = getInHouseSession(resolved);
  if (!origin) return null;
  let captureId = beginBrowserScreenshot(resolved);
  const stale = new Error('Browser screenshot target changed or capture superseded. Request a fresh screenshot.');
  let shot: any = null;
  let lastError: any = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!isCurrentBrowserScreenshot(resolved, captureId)) throw stale;
    try {
      shot = await callInHouseBrowser('screenshot', { sessionId: resolved });
      break;
    } catch (err: any) {
      lastError = err;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 180));
    }
  }
  if (!shot) throw lastError || new Error('Native browser screenshot returned no image.');
  const imgW = Number(shot?.width || 0);
  const imgH = Number(shot?.height || 0);
  const cssW = Number(shot?.viewportWidth || imgW) || imgW;
  const cssH = Number(shot?.viewportHeight || imgH) || imgH;
  // The captured PNG is in physical pixels (devicePixelRatio applied). Map model
  // image coordinates back to CSS pixels for native input via coordinateScale.
  const scaleX = imgW > 0 ? cssW / imgW : 1;
  const scaleY = imgH > 0 ? cssH / imgH : 1;
  const normalized = Math.abs(scaleX - 1) > 0.001 || Math.abs(scaleY - 1) > 0.001;
  const out = {
    base64: String(shot?.base64 || ''),
    width: imgW,
    height: imgH,
    mimeType: shot.mimeType === 'image/jpeg' ? 'image/jpeg' as const : 'image/png' as const,
    viewportWidth: cssW,
    viewportHeight: cssH,
    coordinateScale: { x: scaleX, y: scaleY },
    normalized,
  };
  if (!out.base64.trim() || ![imgW, imgH, cssW, cssH].every(n => Number.isFinite(n) && n > 0)) {
    // A live session that returns an empty/0x0 image means Electron capturePage had
    // nothing to paint (view detached, canvas closed, or tab hidden). Do not collapse
    // this into `null`, which the executor reports as "No browser session".
    throw new Error(
      `Browser screenshot returned an empty image (${imgW}x${imgH}). The in-house browser view is likely hidden or detached; open the browser panel / select the tab and retry, or use browser_observe(action:"snapshot") for DOM state.`,
    );
  }
  // Electron reports cueDoc=null if the document changed during capture.
  if (shot.cueDoc === null
    || (shot.tabId && shot.tabId !== origin.activeTabId) || (shot.sessionId && shot.sessionId !== resolved)
    || (shot.profile && shot.profile !== origin.profileId)) throw stale;
  if (shot.url && shot.url !== origin.url) {
    // The page changed its own address since the last action, and nothing reports that here.
    // Only the tab the picture was taken from is followed, and only to the page in the picture. This drops frames of the old page.
    if (shot.tabId !== origin.activeTabId) throw stale;
    const live: any = await callInHouseBrowser('state', { sessionId: resolved }).catch(() => null);
    if (!isCurrentBrowserScreenshot(resolved, captureId) || live?.sessionId !== resolved || live.attached !== true
      || live.activeTabId !== origin.activeTabId || live.url !== shot.url || (live.profile && live.profile !== origin.profileId)) throw stale;
    upsertInHouseSession(resolved, live);
    captureId = beginBrowserScreenshot(resolved);
  }
  if (!await matchesInHouseScreenshotTarget(resolved, captureId)) throw stale;
  const frame = setLastBrowserScreenshot(resolved, out, captureId);
  if (!frame) throw stale;
  return frame;
}

/** Login view mode for the phone viewer (phone-sized layout on/off). */
export async function browserLoginHandoffView(sessionId: string, mode: 'phone' | 'off', width?: number, height?: number): Promise<any> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) throw new Error('No in-app browser is open for this chat yet.');
  return callInHouseBrowser('login-view', { sessionId: resolved, mode, width, height });
}

/** Editable field rects + nav state so the phone can open its real keyboard. */
export async function browserLoginHandoffState(sessionId: string): Promise<any> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) throw new Error('No in-app browser is open for this chat yet.');
  return callInHouseBrowser('login-state', { sessionId: resolved });
}

export async function browserLoginHandoffNavigate(sessionId: string, action: 'back' | 'forward' | 'reload'): Promise<any> {
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) throw new Error('No in-app browser is open for this chat yet.');
  return callInHouseBrowser('navigate', { sessionId: resolved, action });
}

/**
 * "Use my Chrome": copy the user's existing sign-in for the current site (and
 * its auth providers) from their real Chrome via the paired Personal Chrome
 * extension into this chat's in-app browser, then reload. Chrome's own
 * cookies API returns decrypted values, which sidesteps app-bound encryption
 * (the reason copying Chrome's cookie DB fails on Windows). Values never reach
 * the model; only counts are returned.
 */
export async function browserLoginImportFromChrome(sessionId: string, extraDomains: string[] = []): Promise<{ imported: number; received: number; failedCount: number; domains: string[]; byDomain: Record<string, number>; failed: string[]; url: string; openedUrl: string }> {
  const resolved = resolveSessionId(sessionId);
  const inHouse: any = getInHouseSession(resolved);
  if (!inHouse) throw new Error('No in-app browser is open for this chat yet.');
  const relay = getUserChromeRelay();
  // A suspended MV3 worker reconnects on its next wake; give it a moment
  // instead of failing with a misleading "not paired".
  if (!relay.getStatus().authenticated && !(await relay.waitForPeer(8_000))) {
    throw new Error(relay.disconnectedMessage());
  }
  // The gateway's cached URL goes stale once the user moves to a provider page
  // (e.g. accounts.google.com mid-OAuth). Ask Electron for the live URL and keep
  // the cached one as the originating site.
  let liveUrl = '';
  try { liveUrl = String((await callInHouseBrowser('login-state', { sessionId: resolved }))?.url || ''); } catch {}
  const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return ''; } };
  const providerSet = new Set(LOGIN_IMPORT_PROVIDER_DOMAINS.map(registrableDomain));
  const candidates = [registrableDomain(hostOf(String(inHouse.url || ''))), registrableDomain(hostOf(liveUrl))].filter(Boolean);
  const origin = candidates.find((d) => !providerSet.has(d)) || candidates[0] || '';
  const siblings = candidates.flatMap((d) => LOGIN_IMPORT_SIBLING_DOMAINS[d] || []);
  const domains = [...new Set([...candidates, ...siblings, ...extraDomains.map(registrableDomain), ...LOGIN_IMPORT_PROVIDER_DOMAINS].filter(Boolean))].slice(0, 20);
  console.log(`[login-handoff] import-chrome session=${resolved} origin=${origin || '-'} live=${hostOf(liveUrl) || '-'} domains=${domains.join(',')}`);
  let got: any;
  try {
    got = await relay.request('cookies.forDomains', { domains }, 20_000);
  } catch (err: any) {
    // Chrome keeps running an unpacked extension's OLD service worker until the
    // user presses Reload on it, so a paired v1.0 worker rejects this method.
    if (/Unsupported Personal Chrome relay method/i.test(String(err?.message || err))) {
      throw new Error('Your Chrome is still running the old Prometheus extension. In Chrome open chrome://extensions and press the reload icon on "Prometheus Personal Chrome", then tap Use my Chrome again.');
    }
    throw err;
  }
  const cookies = Array.isArray(got?.cookies) ? got.cookies : [];
  const res: any = await callInHouseBrowser('import-cookies', { sessionId: resolved, cookies });
  const imported = Number(res?.imported || 0);
  // Stamp the sync cache so auto-sync does not re-import the same site right away.
  if (imported > 0 && origin) markSynced(getInHouseSession(resolved)?.profileId || resolveInHouseProfileId(resolved), origin, Date.now());
  const failedCount = Number(res?.failedCount || 0);
  const byDomain: Record<string, number> = res?.byDomain && typeof res.byDomain === 'object' ? res.byDomain : {};
  const failed: string[] = Array.isArray(res?.failed) ? res.failed.map(String) : [];
  // Counts and cookie NAMES@domain for failures only; never cookie values.
  console.log(`[login-handoff] import-chrome result received=${cookies.length} imported=${imported} failed=${failedCount} byDomain=${JSON.stringify(byDomain)}${failed.length ? ` firstFailures=${JSON.stringify(failed.slice(0, 3))}` : ''}`);
  // Reloading /auth/login (or a provider page mid-OAuth) just shows the login
  // form again even when signed in, so open the originating site instead.
  let openedUrl = '';
  if (imported > 0 && origin) {
    openedUrl = `https://${origin === 'openai.com' ? 'chatgpt.com' : origin}/`;
    try { await callInHouseBrowser('navigate', { sessionId: resolved, action: 'open', url: openedUrl }); } catch { openedUrl = ''; }
  }
  if (!openedUrl) { try { await callInHouseBrowser('navigate', { sessionId: resolved, action: 'reload' }); } catch {} }
  return { imported, received: cookies.length, failedCount, domains, byDomain, failed, url: liveUrl || String(inHouse.url || ''), openedUrl };
}

export function browserLoginChromePaired(): boolean {
  try { return !!getUserChromeRelay().getStatus().authenticated; } catch { return false; }
}

export async function browserLoginHandoffFrame(sessionId: string): Promise<{
  base64: string;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  url: string;
  title: string;
}> {
  const shot = await browserVisionScreenshotInHouse(sessionId);
  if (!shot) throw new Error('No in-app browser is open for this chat yet.');
  const inHouse: any = getInHouseSession(resolveSessionId(sessionId));
  return {
    base64: shot.base64,
    width: shot.width,
    height: shot.height,
    viewportWidth: Number(shot.viewportWidth || shot.width),
    viewportHeight: Number(shot.viewportHeight || shot.height),
    url: String(inHouse?.url || ''),
    title: String(inHouse?.title || ''),
  };
}
