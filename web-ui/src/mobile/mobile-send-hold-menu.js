// Hold the composer Send button while a chat run is busy to pick the other
// busy-send action for this one message: "Queue" when Settings steers busy
// sends, "Steer" when Settings queues them. A normal tap is unchanged, and the
// saved setting is never modified. Visual style reuses the queued-item popover.
import {
  BUSY_COMPOSER_MODE_QUEUE,
  normalizeBusyComposerMode,
  oppositeBusyComposerMode,
} from '../features/chat/runtime/busy-composer-mode.js';
// Haptic helpers load lazily: mobile-model-badge.js pulls in browser-only state at
// import time, and the chat runtime (which imports this file) must stay importable
// in Node regression tests. In the app the module is already loaded and cached.
let badgeModule = null;
const loadBadge = () => (badgeModule ||= import('./mobile-model-badge.js').catch(() => ({})));

// The chat runtime imports the busy-send decision from here so it needs one import line.
export { shouldSteerBusySend } from '../features/chat/runtime/busy-composer-mode.js';

// updateComposerSubmitState() in mobile-chat-page-runtime.js labels Send "Queue message"
// exactly when the chat is busy, the composer has content, no question card is
// pending and no message edit is open. That is when the hold menu applies.
export const BUSY_SEND_LABEL = 'Queue message';

export const SEND_HOLD_MS = 420;
const MOVE_TOLERANCE_PX = 10;
const MODE_WAIT_MS = 1500;
const CLICK_SUPPRESS_MS = 700;

const ACTIONS = {
  queue: {
    label: 'Queue',
    aria: 'Queue this message for after the current run',
    icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h12M4 12h12M4 18h8M18 15v6M15 18h6"/></svg>',
  },
  steer: {
    label: 'Steer',
    aria: 'Steer this message into the current run',
    icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg>',
  },
};

// Default pick: submit the composer form with a one-message busyAction. The submit
// handler reads form.dataset.busyAction synchronously while dispatching, so it is
// cleared right after and can never leak into a later tap.
export function submitWithBusyAction(form, action) {
  if (!form) return;
  form.dataset.busyAction = action;
  try { form.requestSubmit(); } finally { delete form.dataset.busyAction; }
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.sendBtn  composer send button (may be wrapped in .pm-haptic-host)
 * @param {() => (path: string) => Promise<any>} [opts.gatewayFetch]  fetcher pinned to the chat's sending gateway
 * @param {() => boolean} [opts.canOffer]  default: Send is labelled BUSY_SEND_LABEL
 * @param {() => Promise<string>|string} [opts.readMode]  default: GET /api/settings/session via gatewayFetch
 * @param {(action: 'queue'|'steer') => void} [opts.onPick]  default: submitWithBusyAction(sendBtn.form, action)
 * @param {() => void} [opts.haptic]
 * @param {(btn: HTMLElement, activate: () => void) => void} [opts.attachHaptic]
 */
export function installMobileSendHoldMenu({
  sendBtn,
  gatewayFetch,
  canOffer = () => sendBtn.isConnected && sendBtn.getAttribute('aria-label') === BUSY_SEND_LABEL,
  readMode = () => gatewayFetch?.()?.('/api/settings/session').then((data) => data?.session?.busyComposerMode),
  onPick = (action) => submitWithBusyAction(sendBtn.form, action),
  haptic = () => { void loadBadge().then((m) => m.pmHaptic?.(12)); },
  attachHaptic = null,
  holdMs = SEND_HOLD_MS,
  stopUntil,
} = {}) {
  const host = sendBtn?.closest?.('.pm-haptic-host') || sendBtn?.parentElement;
  if (!sendBtn || !host || typeof canOffer !== 'function' || typeof onPick !== 'function') return null;
  const stopping = () => stopUntil && sendBtn.classList.contains('is-abort');
  let armed = false;
  const doc = host.ownerDocument || document;
  const win = doc.defaultView || globalThis;
  let timer = null;
  let origin = null;
  let modePromise = null;
  let holdFired = false;
  let suppressUntil = 0;
  let menu = null;
  let openSeq = 0;

  const offer = () => {
    try { return canOffer() === true; } catch { return false; }
  };
  const cancelHold = () => {
    if (timer) win.clearTimeout(timer);
    timer = null;
    origin = null;
  };

  function position() {
    if (!menu) return;
    const rect = host.getBoundingClientRect();
    const width = menu.offsetWidth || 132;
    const height = menu.offsetHeight || 46;
    const viewportWidth = win.innerWidth || rect.right + 8;
    const left = Math.max(8, Math.min(rect.right - width, viewportWidth - width - 8));
    const top = Math.max(8, rect.top - height - 8);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }
  function onOutside(event) {
    if (menu && !menu.contains(event.target)) close();
  }
  function onKey(event) {
    if (event.key === 'Escape') close();
  }
  function close() {
    openSeq += 1;
    if (!menu) return;
    menu.remove();
    menu = null;
    doc.removeEventListener('pointerdown', onOutside, true);
    doc.removeEventListener('keydown', onKey, true);
    win.removeEventListener('resize', position);
    win.visualViewport?.removeEventListener?.('resize', position);
    win.visualViewport?.removeEventListener?.('scroll', position);
  }

  async function resolveMode() {
    try {
      const value = await Promise.race([
        Promise.resolve(modePromise),
        new Promise((resolve) => win.setTimeout(() => resolve(null), MODE_WAIT_MS)),
      ]);
      return normalizeBusyComposerMode(value);
    } catch {
      return BUSY_COMPOSER_MODE_QUEUE;
    }
  }

  async function open() {
    close();
    const seq = openSeq;
    // An unreadable setting falls back to queue, the same default the send path uses.
    const action = oppositeBusyComposerMode(await resolveMode());
    const attach = typeof attachHaptic === 'function' ? attachHaptic : (await loadBadge()).attachMobileButtonHaptic;
    if (seq !== openSeq || !offer() || !host.isConnected) return;
    const spec = ACTIONS[action];
    menu = doc.createElement('div');
    menu.className = 'pm-mobile-queued-popover pm-send-hold-menu';
    menu.setAttribute('role', 'menu');
    menu.dataset.sendHoldAction = action;
    Object.assign(menu.style, { position: 'fixed', right: 'auto', bottom: 'auto', zIndex: '1200' });
    const item = doc.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-label', spec.aria);
    item.className = `pm-mobile-queued-menu-item pm-send-hold-item pm-send-hold-${action}${action === 'steer' ? ' pm-mobile-queued-steer' : ''}`;
    item.dataset.sendHoldAction = action;
    item.innerHTML = `${spec.icon}<span>${spec.label}</span>`;
    menu.appendChild(item);
    doc.body.appendChild(menu);
    const pick = () => {
      close();
      if (offer()) onPick(action);
    };
    if (typeof attach === 'function') attach(item, pick);
    else item.addEventListener('click', pick);
    position();
    doc.addEventListener('pointerdown', onOutside, true);
    doc.addEventListener('keydown', onKey, true);
    win.addEventListener('resize', position);
    win.visualViewport?.addEventListener?.('resize', position);
    win.visualViewport?.addEventListener?.('scroll', position);
  }

  // Track the gesture at document level: a mouse/pen pointer has no implicit
  // capture, so moves and the release can land outside the Send button.
  function trackGesture(on) {
    const method = on ? 'addEventListener' : 'removeEventListener';
    doc[method]('pointermove', onMove, true);
    doc[method]('pointerup', onEnd, true);
    doc[method]('pointercancel', onEnd, true);
  }
  function onDown(event) {
    // A delayed iOS click must not turn an earlier Send gesture into Stop.
    const t = event.timeStamp;
    armed = stopping() && !sendBtn.disabled && (t > 1e12 ? t : performance.timeOrigin + t) >= (stopUntil() || 0);
    if ((event.button ?? 0) > 0 || !offer()) return;
    cancelHold();
    holdFired = false;
    trackGesture(true);
    void loadBadge();
    origin = { x: Number(event.clientX || 0), y: Number(event.clientY || 0) };
    // Read the sending gateway's setting during the hold so the menu opens with the right label.
    modePromise = Promise.resolve().then(() => readMode?.()).catch(() => null);
    timer = win.setTimeout(() => {
      timer = null;
      origin = null;
      if (!offer()) return;
      holdFired = true;
      try { haptic?.(); } catch {}
      void open();
    }, holdMs);
  }
  function onMove(event) {
    if (!timer || !origin) return;
    if (Math.abs(Number(event.clientX || 0) - origin.x) > MOVE_TOLERANCE_PX
      || Math.abs(Number(event.clientY || 0) - origin.y) > MOVE_TOLERANCE_PX) cancelHold();
  }
  function onEnd() {
    trackGesture(false);
    cancelHold();
    if (holdFired) {
      holdFired = false;
      suppressUntil = Date.now() + CLICK_SUPPRESS_MS;
    }
  }
  // The release after a completed hold must not also send/steer through the tap path.
  function onClick(event) {
    const blocked = stopping() && (sendBtn.disabled || (event.detail > 0 && !armed));
    armed = false;
    if (!blocked && !holdFired && Date.now() >= suppressUntil) return;
    holdFired = false;
    suppressUntil = 0;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  }
  function onContextMenu(event) {
    if (timer || holdFired || menu) event.preventDefault();
  }

  host.addEventListener('pointerdown', onDown, true);
  host.addEventListener('click', onClick, true);
  host.addEventListener('contextmenu', onContextMenu, true);
  // Send's label changes whenever the run ends, the draft empties or a question
  // card arrives; drop a stale menu then.
  const labelObserver = typeof win.MutationObserver === 'function'
    ? new win.MutationObserver(() => api.refresh())
    : null;
  labelObserver?.observe(sendBtn, { attributes: true, attributeFilter: ['aria-label'] });

  const api = {
    isOpen: () => !!menu,
    close,
    // Called whenever the composer state changes; drop a stale menu once the run ends or the draft empties.
    refresh() {
      if (menu && !offer()) close();
    },
    dispose() {
      cancelHold();
      trackGesture(false);
      labelObserver?.disconnect();
      close();
      host.removeEventListener('pointerdown', onDown, true);
      host.removeEventListener('click', onClick, true);
      host.removeEventListener('contextmenu', onContextMenu, true);
      if (sendBtn._pmSendHoldMenu === api) delete sendBtn._pmSendHoldMenu;
    },
  };
  sendBtn._pmSendHoldMenu = api;
  return api;
}
