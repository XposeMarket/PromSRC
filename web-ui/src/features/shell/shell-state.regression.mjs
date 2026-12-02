// Regression test for the shell state classes that replace ancestor :has() selectors.
// Run: node web-ui/src/features/shell/shell-state.regression.mjs
//
// The stylesheets key the welcome layout, the docked Sources column and the docked
// canvas rail off these classes. If a class drifts from the DOM it mirrors, the
// layout silently breaks, so every state and every transition is checked here.
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { observeShellState, syncChatWelcomeState, syncRightPanelDockState } from './shell-state.js';

function makeDoc() {
  const { document, window } = parseHTML(`<!doctype html><html><body>
    <div class="workspace">
      <div class="center-col"><div id="chat-view"><div id="chat-messages"></div><div class="chat-input-area"></div></div></div>
      <aside id="right-panel" class="right-panel"></aside>
    </div>
  </body></html>`);
  return { document, window };
}
const bodyHas = (doc, name) => doc.body.classList.contains(name);
const viewHas = (doc) => doc.getElementById('chat-view').classList.contains('has-chat-welcome');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// Right panel: closed / Sources / canvas / canvas closed back to Sources / closed.
{
  const { document } = makeDoc();
  const panel = document.getElementById('right-panel');
  const expect = (sources, canvas, label) => {
    syncRightPanelDockState(document);
    assert.equal(bodyHas(document, 'right-sources-docked'), sources, `${label}: right-sources-docked`);
    assert.equal(bodyHas(document, 'right-canvas-docked'), canvas, `${label}: right-canvas-docked`);
  };
  expect(false, false, 'closed');
  panel.classList.add('open');
  expect(true, false, 'Sources open');
  panel.classList.add('canvas-open');
  expect(false, true, 'canvas open');
  panel.classList.remove('canvas-open');
  expect(true, false, 'canvas closed, Sources still open');
  panel.classList.remove('open');
  expect(false, false, 'panel closed');
  // canvas-open on a closed panel docks nothing (it is not on screen).
  panel.classList.add('canvas-open');
  expect(false, false, 'closed panel with stale canvas-open');
  // Idempotent: repeated syncs do not write the class again.
  let writes = 0;
  const toggle = document.body.classList.toggle.bind(document.body.classList);
  document.body.classList.toggle = (...args) => { writes += 1; return toggle(...args); };
  syncRightPanelDockState(document);
  syncRightPanelDockState(document);
  assert.equal(writes, 0, 'no class writes when nothing changed');
}

// Welcome: only a direct #chat-welcome child of #chat-messages counts.
{
  const { document } = makeDoc();
  const messages = document.getElementById('chat-messages');
  syncChatWelcomeState(null, document);
  assert.equal(viewHas(document), false, 'empty list is not the welcome page');
  messages.innerHTML = '<div class="chat-welcome" id="chat-welcome"></div>';
  syncChatWelcomeState(null, document);
  assert.equal(viewHas(document), true, 'welcome child sets has-chat-welcome');
  messages.innerHTML = '<div class="msg-shell"><div id="chat-welcome"></div></div>';
  syncChatWelcomeState(null, document);
  assert.equal(viewHas(document), false, 'a nested #chat-welcome is not the landing page');
  messages.innerHTML = '<div class="chat-welcome" id="chat-welcome"></div>';
  syncChatWelcomeState(false, document);
  assert.equal(viewHas(document), false, 'an explicit false wins (caller is about to replace the welcome)');
  syncChatWelcomeState(true, document);
  assert.equal(viewHas(document), true, 'an explicit true wins');
}

// Observers keep the classes right for writers that never call the helpers.
{
  const { document, window } = makeDoc();
  if (typeof window.MutationObserver !== 'function') {
    console.log('shell-state: MutationObserver unavailable in linkedom, observer checks skipped');
  } else {
    observeShellState(document);
    observeShellState(document); // idempotent: no second observer
    const panel = document.getElementById('right-panel');
    const messages = document.getElementById('chat-messages');
    panel.classList.add('open');
    await flush();
    assert.equal(bodyHas(document, 'right-sources-docked'), true, 'observer: panel open docks Sources');
    panel.classList.add('canvas-open');
    await flush();
    assert.equal(bodyHas(document, 'right-canvas-docked'), true, 'observer: canvas docks the rail');
    assert.equal(bodyHas(document, 'right-sources-docked'), false, 'observer: canvas undocks Sources');
    messages.innerHTML = '<div class="chat-welcome" id="chat-welcome"></div>';
    await flush();
    assert.equal(viewHas(document), true, 'observer: welcome inserted');
    messages.querySelector('#chat-welcome').remove();
    await flush();
    assert.equal(viewHas(document), false, 'observer: welcome removed');
  }
}

// No document (SSR / tests importing the module) is a no-op, not a throw.
syncRightPanelDockState(null);
syncChatWelcomeState(null, null);
observeShellState(null);

console.log('shell-state regression ok: Sources/canvas dock classes, welcome class, observers, idempotent writes');
