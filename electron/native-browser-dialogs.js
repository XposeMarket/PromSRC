'use strict';
// JavaScript dialogs (alert / confirm / prompt / beforeunload) in in-app browser tabs.
//
// Left alone, Electron shows a native message box owned by the tab's hidden
// automation host: nobody can see it, the renderer blocks on it, and every
// later action on that tab times out until the session is closed. With CDP's
// Page domain enabled, Chromium reports each dialog as
// Page.javascriptDialogOpening and waits for Page.handleJavaScriptDialog, so
// every dialog is answered immediately and recorded for the agent and user.
//
// Default answers follow Playwright: alert OK, confirm Cancel, prompt Cancel
// (null), beforeunload Leave. An action can hold an answer for the next
// confirm/prompt (browser_act ... dialog:"accept" / dialog_text) for 60 s.
//
// Only verified main-page confirm()/prompt() can use that answer (#1116). The
// tab's sandboxed preload exposes two functions in the main world
// (__prometheusPrompt / __prometheusConfirm: read-only, non-configurable,
// a synchronous IPC to main) and, before any page script runs, points the
// page's window.prompt / window.confirm at them. Main answers only a
// registered tab's main frame, and uses the held answer (once) only for the
// document it was armed for; the answer itself lives only in main and is never
// copied into the page. A same-origin frame that calls parent.confirm() runs
// the main page's function, which is no more than that frame can already do.
//
// Everything Chromium reports through CDP is unverified: bundled Electron 33
// (Chromium 130) sends no frameId in Page.javascriptDialogOpening (only
// type/message/url/defaultPrompt/hasBrowserHandler), the URL of a same-URL
// subframe equals the main frame's, and Page.getFrameTree does not answer while
// a dialog is open. So a CDP confirm (an embedded frame, or a page that saved
// the native confirm) is always answered Cancel, and no CDP dialog (alert,
// confirm, beforeunload) ever uses or clears the held answer. Frames without
// the preload get a small prompt() shim that answers Cancel (null), because
// Electron would otherwise throw "prompt() is not supported.".
//
// Readiness (promptReady / confirmReady, operation provisioning) runs no page
// code and uses no answer: the preload confirms over IPC, from this tab's main
// frame and document, that it exposed the functions; then CDP reads the
// window's own property descriptors (Runtime.getProperties, which does not run
// getters) and compares window.prompt / window.confirm with the preload's
// functions by identity (===). A page that replaces one of them is reported
// not ready for that one.

const crypto = require('node:crypto');

const MAX_EVENTS = 20;
const ARM_TTL_MS = 60_000;
const PROMPT_MARKER = '[prometheus-dialog]';
const PROMPT_BRIDGE_CHANNEL = 'prometheus-native-prompt';
// main -> preload readiness check (reply: { kind: 'ready', nonce } on PROMPT_BRIDGE_CHANNEL).
const DIALOG_BRIDGE_CHECK_CHANNEL = 'prometheus-native-dialog-check';
// Main-world names the preload exposes (inhouse-browser-preload.js must match).
const DIALOG_BRIDGE_FUNCTIONS = Object.freeze({ prompt: '__prometheusPrompt', confirm: '__prometheusConfirm' });

// CDP, every frame: only where the preload did not route prompt(), answer Cancel.
const PROMPT_SHIM = `(() => {
  try {
    if (typeof window.${DIALOG_BRIDGE_FUNCTIONS.prompt} === 'function' || window.__prometheusPromptShim) return;
    Object.defineProperty(window, '__prometheusPromptShim', { value: true });
    const shim = function prompt(message) {
      const said = String(message == null ? '' : message).slice(0, 500);
      try { console.debug(${JSON.stringify(PROMPT_MARKER)} + JSON.stringify({ message: said })); } catch {}
      return null;
    };
    Object.defineProperty(window, 'prompt', { value: shim, configurable: true, writable: true });
  } catch {}
})()`;

// Tabs whose bridge main answers: webContents -> { meta, onRecord, checks: Map(nonce -> { doc, done }) }.
const bridgeTabs = new WeakMap();

function decideNativeDialog(meta, type, defaultPrompt, now = Date.now()) {
  const armed = meta && meta.dialogArm && meta.dialogArm.expiresAt > now ? meta.dialogArm : null;
  if (meta) meta.dialogArm = null;
  if (armed) {
    return {
      accept: armed.accept === true,
      how: 'armed',
      promptText: type === 'prompt' && armed.accept === true
        ? String(armed.text != null ? armed.text : (defaultPrompt || ''))
        : undefined,
    };
  }
  if (type === 'alert' || type === 'beforeunload') return { accept: true, how: 'default' };
  return { accept: false, how: 'default' }; // confirm, prompt
}

function recordNativeDialog(meta, entry, onRecord) {
  const events = Array.isArray(meta.dialogEvents) ? meta.dialogEvents : [];
  // CDP and will-prevent-unload both report the same beforeunload: keep one.
  if (entry.type === 'beforeunload' && events.some((e) => e.type === 'beforeunload' && entry.ts - e.ts < 2000)) return;
  events.push(entry);
  meta.dialogEvents = events.slice(-MAX_EVENTS);
  try { onRecord?.(entry); } catch {}
}

function frameIds(frame) {
  try { return frame ? { processId: frame.processId, routingId: frame.routingId } : null; } catch { return null; }
}

/** The tab's current main-frame document: main frame ids plus the committed-navigation count. */
function nativeDialogDocument(wc, meta) {
  let main = null;
  try { main = frameIds(wc && wc.mainFrame); } catch {}
  return { docSeq: Number(meta && meta.dialogDocSeq) || 0, processId: main ? main.processId : null, routingId: main ? main.routingId : null };
}

function sameDialogDocument(a, b) {
  return !!a && !!b && a.docSeq === b.docSeq && a.processId === b.processId && a.routingId === b.routingId
    && a.processId != null && a.routingId != null;
}

/**
 * Main side of the dialog bridge (ipcMain on PROMPT_BRIDGE_CHANNEL). Returns
 * the value for the page: prompt -> string | null (Cancel), confirm -> boolean.
 * Only a registered tab's main frame gets an answer; the held answer is used
 * (once) only by the document it was armed for. A readiness reply is noted
 * and uses nothing.
 */
function answerPromptBridgeRequest(event, payload, now = Date.now()) {
  const kind = payload && payload.kind;
  const refused = kind === 'confirm' ? false : null;
  const sender = event && event.sender;
  const tab = sender ? bridgeTabs.get(sender) : null;
  if (!tab || !tab.meta) return refused;
  const { meta, onRecord } = tab;
  const senderFrame = frameIds(event.senderFrame);
  const doc = nativeDialogDocument(sender, meta);
  if (!senderFrame || senderFrame.processId !== doc.processId || senderFrame.routingId !== doc.routingId) return refused;
  if (kind === 'ready') {
    const check = typeof payload.nonce === 'string' ? tab.checks.get(payload.nonce) : null;
    if (check && !check.doc) { check.doc = doc; check.done(); }
    return null;
  }
  if (kind !== 'prompt' && kind !== 'confirm') return null;
  const message = String(payload.message != null ? payload.message : '').slice(0, 500);
  const arm = meta.dialogArm && meta.dialogArm.expiresAt > now && sameDialogDocument(meta.dialogArm.doc, doc) ? meta.dialogArm : null;
  if (arm) meta.dialogArm = null; // one grant: one answer
  const accept = !!arm && arm.accept === true;
  let url = '';
  try { url = String(sender.getURL?.() || ''); } catch {}
  if (kind === 'confirm') {
    recordNativeDialog(meta, { ts: now, type: 'confirm', message, url, accepted: accept, how: arm ? 'armed' : 'default' }, onRecord);
    return accept;
  }
  const defaultValue = payload.defaultValue != null ? String(payload.defaultValue).slice(0, 4000) : null;
  const value = accept ? String(arm.text != null ? arm.text : (defaultValue == null ? '' : defaultValue)) : null;
  recordNativeDialog(meta, {
    ts: now, type: 'prompt', message, url, accepted: accept, how: arm ? 'armed' : 'default',
    ...(value != null ? { answer: value.slice(0, 200) } : {}),
  }, onRecord);
  return value;
}

/** ipcMain.on(PROMPT_BRIDGE_CHANNEL) handler: always answers, so the page never hangs. */
function handlePromptBridgeIpc(event, payload) {
  let value = payload && payload.kind === 'confirm' ? false : null;
  try { value = answerPromptBridgeRequest(event, payload); } catch {}
  try { event.returnValue = value; } catch {}
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, ms)); }),
  ]).finally(() => clearTimeout(timer));
}

const ATTEST_GROUP = 'prometheus-dialog-attest';
const IDENTICAL = 'function (a, b) { return a === b; }';

/**
 * Readiness of this document's verified dialog channel, without running page
 * code or using an answer. Resolves to { doc, prompt, confirm } (each boolean
 * says window.<name> is the preload's function), or null when the preload did
 * not confirm from this tab's main frame, the document changed, or it timed out.
 */
async function attestDialogBridge(wc, meta, { timeoutMs = 1500 } = {}) {
  const tab = wc ? bridgeTabs.get(wc) : null;
  if (!tab || tab.meta !== meta) return null;
  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  let done;
  const heard = new Promise((resolve) => { done = resolve; });
  const check = { doc: null, done };
  tab.checks.set(nonce, check);
  let dbg = null;
  try {
    if (wc.isDestroyed?.()) return null;
    dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const before = nativeDialogDocument(wc, meta);
    // 1. The preload itself (not page code) says it exposed the functions here.
    wc.mainFrame.send(DIALOG_BRIDGE_CHECK_CHANNEL, nonce);
    await withTimeout(heard, left());
    if (!check.doc) return null;
    // 2. Identity, read natively: own data properties, compared with ===.
    const win = await withTimeout(dbg.sendCommand('Runtime.evaluate', { expression: 'window', objectGroup: ATTEST_GROUP }), left());
    const winId = win && !win.exceptionDetails && win.result && win.result.objectId;
    if (!winId) return null;
    const props = await withTimeout(dbg.sendCommand('Runtime.getProperties', { objectId: winId, ownProperties: true }), left());
    if (!props || props.exceptionDetails || !Array.isArray(props.result)) return null;
    const own = (name) => props.result.find((p) => p && p.name === name);
    const isFn = (p) => !!p && !p.get && !p.set && !!p.value && p.value.type === 'function' && !!p.value.objectId;
    const ready = {};
    for (const kind of ['prompt', 'confirm']) {
      const page = own(kind);
      const bridge = own(DIALOG_BRIDGE_FUNCTIONS[kind]);
      ready[kind] = false;
      if (!isFn(page) || !isFn(bridge) || bridge.writable !== false || bridge.configurable !== false) continue;
      const same = await withTimeout(dbg.sendCommand('Runtime.callFunctionOn', {
        objectId: winId, functionDeclaration: IDENTICAL, returnByValue: true,
        arguments: [{ objectId: page.value.objectId }, { objectId: bridge.value.objectId }],
      }), left());
      ready[kind] = !!same && !same.exceptionDetails && !!same.result && same.result.value === true;
    }
    if (wc.isDestroyed?.()) return null;
    const after = nativeDialogDocument(wc, meta);
    if (!sameDialogDocument(before, check.doc) || !sameDialogDocument(check.doc, after)) return null;
    return { doc: after, prompt: ready.prompt, confirm: ready.confirm };
  } catch { return null; } finally {
    tab.checks.delete(nonce);
    try { dbg?.sendCommand('Runtime.releaseObjectGroup', { objectGroup: ATTEST_GROUP }).catch(() => {}); } catch {}
  }
}

/** Operation provisioning: the document when its prompt or confirm is verified, else null. */
async function attestPromptBridge(wc, meta, options) {
  const r = await attestDialogBridge(wc, meta, options);
  return r && (r.prompt || r.confirm) ? r.doc : null;
}

function installNativeDialogHandling(wc, meta, { onRecord, log } = {}) {
  if (!wc || wc.isDestroyed?.() || !meta || meta.dialogHandlingInstalled) return;
  meta.dialogHandlingInstalled = true;
  bridgeTabs.set(wc, { meta, onRecord, checks: new Map() });
  const dbg = wc.debugger;
  const enable = () => {
    try { if (!dbg.isAttached()) dbg.attach('1.3'); } catch (error) {
      log?.(`dialog handling attach failed: ${error?.message || error}`);
      return;
    }
    // Never awaited: on a never-painted tab Page.enable resolves only once the
    // renderer is alive, and nothing here may block tab creation.
    dbg.sendCommand('Page.enable').catch(() => {});
    dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: PROMPT_SHIM }).catch(() => {});
  };
  dbg.on('message', (_event, method, params) => {
    if (method !== 'Page.javascriptDialogOpening') return;
    const type = String(params?.type || 'alert');
    // Unverified (see the header): the default answer; the held answer is neither used nor cleared.
    const decision = decideNativeDialog(null, type, params?.defaultPrompt);
    const entry = {
      ts: Date.now(),
      type,
      message: String(params?.message || '').slice(0, 500),
      url: String(params?.url || wc.getURL?.() || ''),
      accepted: decision.accept,
      how: decision.how,
      channel: 'native',
    };
    // Record before answering: the action that opened the dialog finishes the
    // moment it is answered, and its result must already include the dialog.
    recordNativeDialog(meta, entry, onRecord);
    dbg.sendCommand('Page.handleJavaScriptDialog', { accept: decision.accept }).catch((error) => {
      entry.error = String(error?.message || error);
    });
  });
  // Something else detached the debugger (DevTools, a crash): re-enable.
  dbg.on('detach', () => setTimeout(() => { try { if (!wc.isDestroyed()) enable(); } catch {} }, 300));
  // Fallback when CDP is not handling it: leave the page instead of failing the
  // navigation with ERR_FAILED (-2).
  wc.on('will-prevent-unload', (event) => {
    event.preventDefault();
    recordNativeDialog(meta, {
      ts: Date.now(), type: 'beforeunload', message: 'The page asked to confirm leaving.',
      url: String(wc.getURL?.() || ''), accepted: true, how: 'default',
    }, onRecord);
  });
  // A committed main-frame document change: answers held for the old document no longer apply.
  wc.on('did-navigate', () => { meta.dialogDocSeq = (Number(meta.dialogDocSeq) || 0) + 1; });
  // Bridge-less prompts (subframes) answered Cancel. The page can write this
  // marker itself, so it only ever records a default Cancel and never touches the arm.
  wc.on('console-message', (_event, _level, message) => {
    const text = String(message || '');
    if (!text.startsWith(PROMPT_MARKER)) return;
    try {
      const data = JSON.parse(text.slice(PROMPT_MARKER.length));
      recordNativeDialog(meta, {
        ts: Date.now(), type: 'prompt', message: String(data?.message || '').slice(0, 500),
        url: String(wc.getURL?.() || ''), accepted: false, how: 'default', channel: 'native',
      }, onRecord);
    } catch {}
  });
  // Pages that loaded before the debugger script was registered get the shim too
  // (a no-op where the preload routed prompt()).
  wc.on('dom-ready', () => { wc.executeJavaScript(PROMPT_SHIM, true).catch(() => {}); });
  enable();
}

/**
 * Manual arm (/dialog-arm, no operation): the answer for the next verified
 * main-page confirm/prompt on this tab (60 s), kept in main only and bound to
 * the current document. promptReady / confirmReady say whether this
 * document's window.prompt / window.confirm are the verified ones.
 */
async function armNativeDialog(wc, meta, { accept, text } = {}, { attest = attestDialogBridge } = {}) {
  const armed = {
    opId: null, accept: accept === true, text: text == null ? undefined : String(text),
    expiresAt: Date.now() + ARM_TTL_MS, doc: nativeDialogDocument(wc, meta),
  };
  meta.dialogArm = armed;
  const r = await Promise.resolve().then(() => attest(wc, meta)).catch(() => null);
  const current = !!r && sameDialogDocument(r.doc, armed.doc);
  return { armed: true, accept: armed.accept, expiresAt: armed.expiresAt, promptReady: current && r.prompt === true, confirmReady: current && r.confirm === true };
}


/**
 * Dialogs not yet reported to the gateway, oldest first. Each one is returned
 * once, so a dialog a page opens between two tool calls still reaches the next
 * tool result instead of being lost.
 */
function takeUnreportedNativeDialogs(metas) {
  const out = [];
  for (const meta of metas) {
    for (const entry of meta?.dialogEvents || []) {
      if (entry.reported) continue;
      entry.reported = true;
      out.push({ ...entry, tabId: meta.tabId || '' });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

function clip(text, max = 140) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Plain-language lines for tool results, e.g. 'Page dialog (confirm) "Delete?": answered Cancel (default).' */
function describeNativeDialogs(events = []) {
  return events.map((e) => {
    const said = e.message ? ` "${clip(e.message)}"` : '';
    let answer;
    if (e.type === 'alert') answer = 'closed it with OK';
    else if (e.type === 'beforeunload') answer = 'left the page';
    else if (e.type === 'prompt') answer = e.accepted ? `answered ${JSON.stringify(clip(e.answer ?? '', 80))}` : 'answered Cancel (null)';
    else answer = e.accepted ? 'answered OK' : 'answered Cancel';
    let hint = '';
    if (e.how === 'default' && (e.type === 'confirm' || e.type === 'prompt')) {
      hint = e.channel === 'native'
        ? ' It did not come from the main page\'s verified dialog channel (for example an embedded frame), so it is always answered Cancel.'
        : ' To answer OK instead, repeat the action with dialog:"accept"' + (e.type === 'prompt' ? ' and dialog_text.' : '.');
    }
    const failed = e.error ? ` (could not answer: ${clip(e.error, 80)})` : '';
    return `Page dialog (${e.type})${said}: ${answer}${e.how === 'armed' ? ' as requested' : ''}.${failed}${hint}`;
  });
}

module.exports = {
  PROMPT_SHIM,
  PROMPT_MARKER,
  PROMPT_BRIDGE_CHANNEL,
  DIALOG_BRIDGE_CHECK_CHANNEL,
  DIALOG_BRIDGE_FUNCTIONS,
  decideNativeDialog,
  recordNativeDialog,
  nativeDialogDocument,
  sameDialogDocument,
  answerPromptBridgeRequest,
  handlePromptBridgeIpc,
  attestDialogBridge,
  attestPromptBridge,
  installNativeDialogHandling,
  armNativeDialog,
  takeUnreportedNativeDialogs,
  describeNativeDialogs,
};
