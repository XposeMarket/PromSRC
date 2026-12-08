// The main composer moves the same bound button between its input row and footer.
// Keep that node (including capture-phase guard identity), never a cloned action.
export function watchDesktopSendControl(doc) {
  const area = doc?.querySelector?.('#chat-view > .chat-input-area');
  const button = area?.querySelector('#send-btn');
  if (!button) return;
  const observer = new MutationObserver(() => {
    if (!area.isConnected || area.contains(button)) return;
    // A re-rendered main composer owns its own Send; leave that one alone. The
    // original node is pulled back even while still connected elsewhere (a split
    // pane's composer), because closing that pane would delete it.
    const current = doc.getElementById('send-btn');
    if (current && current !== button && area.contains(current)) return;
    const host = area.querySelector(area.classList.contains('ea-minimal-composer') ? ':scope > .agent-toggle' : ':scope > .chat-input-row');
    if (!host) return;
    host.append(button);
    doc.defaultView.updateDesktopComposerSendButton?.();
  });
  // Only the immediate toolbar children change ownership. Don't observe tokens,
  // icon animations, the transcript, or the rest of the document.
  for (const host of area.querySelectorAll(':scope > .chat-input-row, :scope > .agent-toggle')) {
    observer.observe(host, { childList: true });
  }
}
