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
// page scripts instead of answering. A small main-world shim returns Chrome's
// Cancel answer (null) or the armed text, and reports through a console marker.

const MAX_EVENTS = 20;
const ARM_TTL_MS = 60_000;
const PROMPT_MARKER = '[prometheus-dialog]';

const PROMPT_SHIM = `(() => {
  try {
    if (window.__prometheusPromptShim) return;
    Object.defineProperty(window, '__prometheusPromptShim', { value: true });
    const shim = function prompt(message, defaultValue) {
      const armed = window.__prometheusPromptAnswer;
      window.__prometheusPromptAnswer = undefined;
      const accept = !!(armed && armed.accept);
      const value = accept ? String(armed.text != null ? armed.text : (defaultValue == null ? '' : defaultValue)) : null;
      try { console.debug(${JSON.stringify(PROMPT_MARKER)} + JSON.stringify({ message: String(message == null ? '' : message).slice(0, 500), accepted: accept, armed: !!armed })); } catch {}
      return value;
    };
    Object.defineProperty(window, 'prompt', { value: shim, configurable: true, writable: true });
  } catch {}
})()`;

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

function clearPagePromptAnswer(wc) {
  try { if (!wc.isDestroyed?.()) wc.executeJavaScript('window.__prometheusPromptAnswer = undefined;', true).catch(() => {}); } catch {}
}

function installNativeDialogHandling(wc, meta, { onRecord, log } = {}) {
  if (!wc || wc.isDestroyed?.() || !meta || meta.dialogHandlingInstalled) return;
  meta.dialogHandlingInstalled = true;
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
    const decision = decideNativeDialog(meta, type, params?.defaultPrompt);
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
    dbg.sendCommand('Page.handleJavaScriptDialog', answer).then(() => {
      // An arm answers exactly one dialog: drop the page-side prompt answer too.
      if (decision.how === 'armed') clearPagePromptAnswer(wc);
    }, (error) => {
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
  wc.on('console-message', (_event, _level, message) => {
    const text = String(message || '');
    if (!text.startsWith(PROMPT_MARKER)) return;
    try {
      const data = JSON.parse(text.slice(PROMPT_MARKER.length));
      // The prompt used the arm on the page side: it must not answer a later confirm.
      if (data.armed) meta.dialogArm = null;
      recordNativeDialog(meta, {
        ts: Date.now(), type: 'prompt', message: String(data.message || '').slice(0, 500),
        url: String(wc.getURL?.() || ''), accepted: data.accepted === true, how: data.armed ? 'armed' : 'default',
      }, onRecord);
    } catch {}
  });
  // Pages that loaded before the debugger script was registered get the shim too.
  wc.on('dom-ready', () => { wc.executeJavaScript(PROMPT_SHIM, true).catch(() => {}); });
  enable();
}

/**
 * Arm the answer for the next dialog this tab opens (60 s). Resolves once the
 * page-side prompt answer is set (bounded, so a busy page cannot stall it).
 */
async function armNativeDialog(wc, meta, { accept, text } = {}) {
  const armed = { accept: accept === true, text: text == null ? undefined : String(text), expiresAt: Date.now() + ARM_TTL_MS };
  meta.dialogArm = armed;
  if (wc && !wc.isDestroyed?.()) {
    let timer;
    await Promise.race([
      wc.executeJavaScript(`window.__prometheusPromptAnswer = ${JSON.stringify({ accept: armed.accept, text: armed.text })};`, true).catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, 1500); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
  }
  return { armed: true, accept: armed.accept, expiresAt: armed.expiresAt };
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
  decideNativeDialog,
  recordNativeDialog,
  installNativeDialogHandling,
  armNativeDialog,
  takeUnreportedNativeDialogs,
  describeNativeDialogs,
};
