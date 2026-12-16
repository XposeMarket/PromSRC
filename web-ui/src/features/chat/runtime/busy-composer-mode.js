// Shared rule for what the composer does when a message is sent while the chat run is busy.
// 'queue' (default): the message joins the queue and runs next (today's behavior).
// 'steer': the message is queued and then immediately steered into the active run.
// The server persists this as session.busyComposerMode (GET/POST /api/settings/session).

export const BUSY_COMPOSER_MODE_QUEUE = 'queue';
export const BUSY_COMPOSER_MODE_STEER = 'steer';

export function normalizeBusyComposerMode(value) {
  return value === BUSY_COMPOSER_MODE_STEER ? BUSY_COMPOSER_MODE_STEER : BUSY_COMPOSER_MODE_QUEUE;
}

export function shouldAutoSteerBusyTurn({ mode, isQueuedReplay = false, sessionBusy = false } = {}) {
  return normalizeBusyComposerMode(mode) === BUSY_COMPOSER_MODE_STEER
    && sessionBusy === true
    && isQueuedReplay !== true;
}

// One-message override for a busy send: mobile "hold Send" and desktop Ctrl/Cmd+Enter
// pick the other action without changing the saved setting. Anything else means
// "no override, use the setting".
export function normalizeBusySendOverride(value) {
  return value === BUSY_COMPOSER_MODE_QUEUE || value === BUSY_COMPOSER_MODE_STEER ? value : '';
}

export function oppositeBusyComposerMode(mode) {
  return normalizeBusyComposerMode(mode) === BUSY_COMPOSER_MODE_STEER
    ? BUSY_COMPOSER_MODE_QUEUE
    : BUSY_COMPOSER_MODE_STEER;
}

// Desktop shortcut: Ctrl+Enter (Cmd+Enter on Mac) sends with the opposite busy action.
export function isBusySendAlternateKey(event) {
  return event?.key === 'Enter'
    && Boolean(event.shiftKey) === (globalThis.document?.documentElement?.dataset?.chatSend === 'modifier')
    && event.keyCode !== 229 && !event.repeat && !event.altKey
    && (event.ctrlKey === true || event.metaKey === true)
    && event.isComposing !== true;
}

export function busySendShortcutLabel(nav = globalThis.navigator) {
  const platform = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '');
  const mod = /mac|iphone|ipad/i.test(platform) ? '\u2318' : 'Ctrl';
  return mod + (globalThis.document?.documentElement?.dataset?.chatSend === 'modifier' ? '+Shift+Enter' : '+Enter');
}

// Desktop composer copy while a run is busy, so the shortcut is discoverable.
export function busyComposerHint(mode, shortcut = busySendShortcutLabel()) {
  const send = shortcut.includes('+Shift+') ? shortcut.replace('+Shift+', '+') : 'Enter';
  return normalizeBusyComposerMode(mode) === BUSY_COMPOSER_MODE_STEER
    ? { placeholder: `Prom is working. ${send} steers it in, ${shortcut} queues it.`, title: `Steer into the current run (${shortcut} queues)` }
    : { placeholder: `Prom is working. ${send} queues it, ${shortcut} steers it in.`, title: `Queue next prompt (${shortcut} steers)` };
}

// Desktop composer keydown -> sendChat options. Ctrl/Cmd+Enter asks for the opposite
// of the cached setting for this one message; plain Enter passes no override.
export function busySendOptionsForKey(event, mode = getCachedBusyComposerMode()) {
  return isBusySendAlternateKey(event) ? { busyAction: oppositeBusyComposerMode(mode) } : {};
}

// Desktop Send tooltip + composer placeholder for the busy/idle states.
export function applyBusyComposerHint({ sendBtn, input, busy = false, count = 0, mode = getCachedBusyComposerMode() } = {}) {
  const hint = busyComposerHint(mode);
  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.title = busy ? `${hint.title}${count ? `, ${count} queued` : ''}` : 'Send';
  }
  if (input) input.placeholder = busy ? hint.placeholder : 'Send Prometheus a message';
}

// Mobile: a busy send was just queued durably; should it be steered now?
// A one-message override (hold-Send pick) wins without a settings read. Otherwise
// read the sending gateway's live setting (another surface may have changed it);
// a failed read leaves the item queued.
export async function shouldSteerBusySend(override, sessionBusy, readSettings) {
  if (sessionBusy !== true) return false;
  const forced = normalizeBusySendOverride(override);
  if (forced) return forced === BUSY_COMPOSER_MODE_STEER;
  const data = await Promise.resolve().then(() => readSettings?.()).catch(() => null);
  return shouldAutoSteerBusyTurn({ mode: data?.session?.busyComposerMode, sessionBusy: true });
}

// Per-surface cache. Each surface loads it once at startup and refreshes it after a save.
let cachedMode = BUSY_COMPOSER_MODE_QUEUE;
let busyRevision = 0;

export function getCachedBusyComposerMode() {
  return cachedMode;
}

export function setCachedBusyComposerMode(value) {
  busyRevision++;
  cachedMode = normalizeBusyComposerMode(value);
  return cachedMode;
}

// fetchJson(url) must resolve to the parsed JSON body of GET /api/settings/session.
export async function loadBusyComposerModeFromServer(fetchJson) {
  const revision = ++busyRevision;
  try {
    const data = await fetchJson('/api/settings/session');
    if (revision !== busyRevision || !data?.session) return cachedMode;
    return setCachedBusyComposerMode(data?.session?.busyComposerMode);
  } catch {
    return cachedMode;
  }
}
