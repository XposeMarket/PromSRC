// The spot in a chat for ask cards that own live DOM (typed secrets, agent requests, plugin setup).
// Approvals and questions are painted into the question popover instead. Both sit in the same place:
// just above the message box on desktop, in the message box's place on the phone.

const showing = (dock) => [...(dock?.children || [])].some((slot) => !slot.hidden && slot.childElementCount > 0);

/** True while a card from here has the message box's place. */
export const askDockShowing = (root = document) => showing(root.querySelector?.('.ask-dock'));

function follow(dock, phone) {
  const announce = () => (phone ? window.__pmMobileQuestionComposerChanged?.() : window.dispatchEvent(new CustomEvent('prom-ask-dock')));
  let frame = 0;
  const schedule = () => { frame ||= requestAnimationFrame(() => { frame = 0; if (dock.isConnected) announce(); }); };
  if (typeof MutationObserver === 'function') new MutationObserver(schedule).observe(dock, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  schedule();
}

const chatComposer = () => (document.body.classList.contains('pm-mobile-active')
  ? document.getElementById('pm-composer')
  : document.querySelector('#chat-view > .chat-input-area:not([data-canonical-secondary-composer])'));

/** One owner's place in the dock, or null when no chat is on screen. The first owner with a card shows. */
export function askDockSlot(name, composer = chatComposer()) {
  if (!composer) return null;
  const phone = composer.id === 'pm-composer';
  let dock = composer.querySelector(':scope > .ask-dock');
  if (!dock) {
    dock = document.createElement('div');
    dock.className = phone ? 'ask-dock pm-mobile-question-popover' : 'ask-dock';
    dock.setAttribute('aria-live', 'polite');
    // A card's own form must not also send the chat message it sits on.
    dock.addEventListener('submit', (event) => event.stopPropagation());
    composer.prepend(dock);
    follow(dock, phone);
  }
  let slot = dock.querySelector(`:scope > [data-ask-slot="${name}"]`);
  if (!slot) {
    slot = document.createElement('div');
    slot.dataset.askSlot = name;
    dock.append(slot);
  }
  return slot;
}
