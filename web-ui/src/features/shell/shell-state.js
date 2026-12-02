// Shell state classes that replace ancestor :has() selectors.
//
// Chromium re-checks a :has() anchor on DOM mutations below it, and when the
// :has() is not the rightmost compound (`#chat-view:has(...) > .chat-input-area`)
// it restyles the anchor's whole subtree. Anchors on body, .workspace and
// #chat-view therefore restyled the entire chat on every streamed write and on
// every composer update. These classes carry the same state on the same
// elements; callers sync them right after the DOM change so layout reads in the
// same task already see the new state, and observers catch any other writer.
//
//   body.right-sources-docked    #right-panel.open:not(.canvas-open)
//   body.right-canvas-docked     #right-panel.open.canvas-open
//   #chat-view.has-chat-welcome  #chat-messages > #chat-welcome exists
//
// (Multi-chat tabs already mirror their state as body.prom-multi-chat-tabs-active.)

function setClass(el, name, on) {
  if (el && el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

export function syncRightPanelDockState(doc = globalThis.document) {
  const body = doc?.body;
  if (!body) return;
  const panel = doc.getElementById('right-panel');
  const open = !!panel && panel.classList.contains('open');
  const canvas = open && panel.classList.contains('canvas-open');
  setClass(body, 'right-sources-docked', open && !canvas);
  setClass(body, 'right-canvas-docked', canvas);
}

/** `present` skips the DOM check when the caller already knows the next state. */
export function syncChatWelcomeState(present = null, doc = globalThis.document) {
  const view = doc?.getElementById?.('chat-view');
  if (!view) return;
  const messages = doc.getElementById('chat-messages');
  const has = typeof present === 'boolean'
    ? present
    : !!messages?.querySelector(':scope > #chat-welcome');
  setClass(view, 'has-chat-welcome', has);
}

const observed = new WeakSet();

/** Safety net for writers that do not call the sync helpers. Idempotent. */
export function observeShellState(doc = globalThis.document) {
  const Observer = doc?.defaultView?.MutationObserver || globalThis.MutationObserver;
  if (typeof Observer !== 'function') return;
  const panel = doc.getElementById('right-panel');
  if (panel && !observed.has(panel)) {
    observed.add(panel);
    new Observer(() => syncRightPanelDockState(doc)).observe(panel, { attributes: true, attributeFilter: ['class'] });
  }
  const messages = doc.getElementById('chat-messages');
  if (messages && !observed.has(messages)) {
    observed.add(messages);
    new Observer(() => syncChatWelcomeState(null, doc)).observe(messages, { childList: true });
  }
  syncRightPanelDockState(doc);
  syncChatWelcomeState(null, doc);
}
