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
// (null), beforeunload Leave. An action can arm the answer for the next dialog
// (browser_act ... dialog:"accept" / dialog_text) for 60 seconds.
//
// Electron throws "prompt() is not supported." in every renderer, which breaks
// page scripts instead of answering. A small main-world shim answers prompt()
// through the tab's sandboxed preload (__prometheusPromptBridge, a synchronous
// IPC to main). The armed answer lives only in main: it is never copied into
// the page, main hands it out once, only to the main frame of the document it
// was armed for, and records the prompt itself (#1116). Without the bridge (a
// subframe, a page the preload did not run in) the shim answers Cancel (null).
//
// Readiness (promptReady / operation provisioning) is attested end to end: main
// calls the page's actual window.prompt with a single-use random challenge and
// is ready only when that challenge reaches main through the real preload IPC
// from this tab's main frame, on the same document. A page-written marker or
// a stand-in prompt/bridge that does not reach main never attests.
//
// Confirm/alert/beforeunload go through CDP. An arm is consumed there only by
// the document it was armed for. Bundled Electron 33 (Chromium 130) sends no
// frameId in Page.javascriptDialogOpening (only type/message/url/defaultPrompt/
// hasBrowserHandler, verified on a real tab), and Page.getFrameTree does not
// answer while a dialog is open, so a same-document subframe cannot be told
// apart from the main frame here; the URL is not used as a stand-in (#1116).

const crypto = require('node:crypto');

const MAX_EVENTS = 20;
const ARM_TTL_MS = 60_000;
const PROMPT_MARKER = '[prometheus-dialog]';
const PROMPT_BRIDGE_CHANNEL = 'prometheus-native-prompt';
const PROMPT_BRIDGE_NAME = '__prometheusPromptBridge';

const PROMPT_SHIM = `(() => {
  try {
    if (window.__prometheusPromptShim) return;
    Object.defineProperty(window, '__prometheusPromptShim', { value: true });
    const shim = function prompt(message, defaultValue) {
      const said = String(message == null ? '' : message).slice(0, 500);
      const bridge = window.${PROMPT_BRIDGE_NAME};
      if (typeof bridge === 'function') {
        try { const value = bridge(said, defaultValue == null ? null : String(defaultValue)); return typeof value === 'string' ? value : null; } catch { return null; }
      }
      // No bridge here: Cancel, reported as a default answer only.
      try { console.debug(${JSON.stringify(PROMPT_MARKER)} + JSON.stringify({ message: said })); } catch {}
      return null;
    };
    Object.defineProperty(window, 'prompt', { value: shim, configurable: true, writable: true });
  } catch {}
})()`;

// Readiness probe (main world of the main frame): the page's own prompt() with a
// single-use challenge, which only counts once main receives it over the bridge.
const PROMPT_ATTEST_PREFIX = '[prometheus-prompt-attest]';
function promptBridgeProbe(challenge) {
  return `(() => { try { window.prompt(${JSON.stringify(String(challenge))}); } catch {} return true; })()`;
}

// Tabs whose prompt bridge main answers: webContents -> { meta, onRecord, attests: Map(challenge -> doc|null) }.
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
 * Main side of the prompt bridge (ipcMain sendSync). Returns the string to
 * hand back to prompt(), or null (Cancel). Only a registered tab's main frame
 * gets an answer; an arm is used (once) only by the document it was armed for.
 */
function answerPromptBridgeRequest(event, payload, now = Date.now()) {
  const sender = event && event.sender;
  const tab = sender ? bridgeTabs.get(sender) : null;
  if (!tab || !tab.meta) return null;
  const { meta, onRecord } = tab;
  const senderFrame = frameIds(event.senderFrame);
  const doc = nativeDialogDocument(sender, meta);
  if (!senderFrame || senderFrame.processId !== doc.processId || senderFrame.routingId !== doc.routingId) return null;
  // An attestation challenge (unguessable, single use): note which document it
  // arrived from; not a page dialog, so no record and the grant stays.
  const raw = payload && typeof payload.message === 'string' ? payload.message : null;
  if (raw && tab.attests && tab.attests.has(raw)) {
    if (tab.attests.get(raw) === null) tab.attests.set(raw, doc);
    return null;
  }
  const message = String(payload && payload.message != null ? payload.message : '').slice(0, 500);
  const defaultValue = payload && payload.defaultValue != null ? String(payload.defaultValue).slice(0, 4000) : null;
  const arm = meta.dialogArm && meta.dialogArm.expiresAt > now && sameDialogDocument(meta.dialogArm.doc, doc) ? meta.dialogArm : null;
  if (arm) meta.dialogArm = null; // one grant: one answer
  const accept = !!arm && arm.accept === true;
  const value = accept ? String(arm.text != null ? arm.text : (defaultValue == null ? '' : defaultValue)) : null;
  let url = '';
  try { url = String(sender.getURL?.() || ''); } catch {}
  recordNativeDialog(meta, {
    ts: now, type: 'prompt', message, url, accepted: accept, how: arm ? 'armed' : 'default',
    ...(value != null ? { answer: value.slice(0, 200) } : {}),
  }, onRecord);
  return value;
}

/** ipcMain.on(PROMPT_BRIDGE_CHANNEL) handler: always answers, so the page never hangs. */
function handlePromptBridgeIpc(event, payload) {
  let value = null;
  try { value = answerPromptBridgeRequest(event, payload); } catch { value = null; }
  try { event.returnValue = value; } catch {}
}

/**
 * Attest that this document's prompt() really reaches main: CDP calls the
 * page's window.prompt with a fresh challenge; ready only if main received that
 * challenge over the preload IPC from this tab's main frame, on the same
 * document before, during and after, with no exceptionDetails. Resolves to that
 * document, or null (not ready / changed / timed out).
 */
async function attestPromptBridge(wc, meta, { timeoutMs = 1500 } = {}) {
  const tab = wc ? bridgeTabs.get(wc) : null;
  if (!tab || tab.meta !== meta) return null;
  const challenge = `${PROMPT_ATTEST_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
  tab.attests.set(challenge, null);
  try {
    if (wc.isDestroyed?.()) return null;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const before = nativeDialogDocument(wc, meta);
    let timer;
    const res = await Promise.race([
      dbg.sendCommand('Runtime.evaluate', { expression: promptBridgeProbe(challenge), returnByValue: true }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    const heard = tab.attests.get(challenge);
    if (!res || res.exceptionDetails || !heard || wc.isDestroyed?.()) return null;
    const after = nativeDialogDocument(wc, meta);
    return sameDialogDocument(before, heard) && sameDialogDocument(heard, after) ? after : null;
  } catch { return null; } finally { tab.attests.delete(challenge); }
}

function installNativeDialogHandling(wc, meta, { onRecord, log } = {}) {
  if (!wc || wc.isDestroyed?.() || !meta || meta.dialogHandlingInstalled) return;
  meta.dialogHandlingInstalled = true;
  bridgeTabs.set(wc, { meta, onRecord, attests: new Map() });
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
    // Only the document the arm was made for may use it; otherwise the default
    // answer and the arm stays for its own document (see the header on frames).
    const arm = meta.dialogArm;
    const ownDocument = !!arm && sameDialogDocument(arm.doc, nativeDialogDocument(wc, meta));
    const decision = decideNativeDialog(ownDocument ? meta : null, type, params?.defaultPrompt);
    const entry = {
      ts: Date.now(),
      type,
      message: String(params?.message || '').slice(0, 500),
      url: String(params?.url || wc.getURL?.() || ''),
      accepted: decision.accept,
      how: decision.how,
      ...(decision.promptText != null ? { answer: decision.promptText.slice(0, 200) } : {}),
    };
    const answer = decision.promptText != null
      ? { accept: decision.accept, promptText: decision.promptText }
      : { accept: decision.accept };
    // Record before answering: the action that opened the dialog finishes the
    // moment it is answered, and its result must already include the dialog.
    recordNativeDialog(meta, entry, onRecord);
    dbg.sendCommand('Page.handleJavaScriptDialog', answer).catch((error) => {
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
  // A committed main-frame document change: arms bound to the old document no longer answer prompts.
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
        url: String(wc.getURL?.() || ''), accepted: false, how: 'default',
      }, onRecord);
    } catch {}
  });
  // Pages that loaded before the debugger script was registered get the shim too.
  wc.on('dom-ready', () => { wc.executeJavaScript(PROMPT_SHIM, true).catch(() => {}); });
  enable();
}

/**
 * Manual arm (/dialog-arm, no operation): the answer for the next dialog this
 * tab opens (60 s), kept in main only and bound to the current document for
 * prompt(). promptReady says whether this document's prompt bridge attested;
 * an accept arm still answers alert/confirm through CDP when it did not.
 */
async function armNativeDialog(wc, meta, { accept, text } = {}, { attest = attestPromptBridge } = {}) {
  const armed = {
    opId: null, accept: accept === true, text: text == null ? undefined : String(text),
    expiresAt: Date.now() + ARM_TTL_MS, doc: nativeDialogDocument(wc, meta),
  };
  meta.dialogArm = armed;
  const doc = await attest(wc, meta).catch(() => null);
  const promptReady = !!doc && sameDialogDocument(doc, armed.doc);
  return { armed: true, accept: armed.accept, expiresAt: armed.expiresAt, promptReady };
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
    const hint = e.how === 'default' && (e.type === 'confirm' || e.type === 'prompt')
      ? ' To answer OK instead, repeat the action with dialog:"accept"' + (e.type === 'prompt' ? ' and dialog_text.' : '.')
      : '';
    const failed = e.error ? ` (could not answer: ${clip(e.error, 80)})` : '';
    return `Page dialog (${e.type})${said}: ${answer}${e.how === 'armed' ? ' as requested' : ''}.${failed}${hint}`;
  });
}

module.exports = {
  PROMPT_SHIM,
  PROMPT_MARKER,
  PROMPT_BRIDGE_CHANNEL,
  PROMPT_BRIDGE_NAME,
  PROMPT_ATTEST_PREFIX,
  promptBridgeProbe,
  decideNativeDialog,
  recordNativeDialog,
  nativeDialogDocument,
  sameDialogDocument,
  answerPromptBridgeRequest,
  handlePromptBridgeIpc,
  attestPromptBridge,
  installNativeDialogHandling,
  armNativeDialog,
  takeUnreportedNativeDialogs,
  describeNativeDialogs,
};
