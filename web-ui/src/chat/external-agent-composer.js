// The desktop composer: the input on top, its controls in one row below. Moves the native controls, keeping their handlers.
export function mountMinimalAgentComposer() {
  // Main composer only. Split panes render their composers inside #chat-messages,
  // which precedes the main one, so a descendant match picked a pane's clone and
  // moved the real #send-btn into it; closing the pane deleted Send/Stop.
  const area = document.querySelector('#chat-view > .chat-input-area:not([data-canonical-secondary-composer])');
  if (!area || area.classList.contains('ea-minimal-composer')) return;
  const row = area.querySelector(':scope > .chat-input-row');
  const footer = area.querySelector(':scope > .agent-toggle');
  const send = area.querySelector('#send-btn');
  if (!row || !footer || !send) return;
  area.classList.add('ea-minimal-composer');
  // Move the paperclip and shield as one group so the switcher cannot split them.
  const attachments = row.querySelector('.chat-attachment-controls');
  if (attachments) footer.prepend(attachments);
  const voice = row.querySelector('#chat-voice-btn');
  if (voice) footer.appendChild(voice);
  footer.appendChild(send);
}
