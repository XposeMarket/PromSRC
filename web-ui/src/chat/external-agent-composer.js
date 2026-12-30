// Desktop connected-agent layout: move the native controls, keeping their handlers.
let restore = null;
export function mountMinimalAgentComposer(enabled) {
  if (!enabled) { restore?.(); restore = null; return; }
  // Main composer only. Split panes render their composers inside #chat-messages,
  // which precedes the main one, so a descendant match picked a pane's clone and
  // moved the real #send-btn into it; closing the pane deleted Send/Stop.
  const area = document.querySelector('#chat-view > .chat-input-area:not([data-canonical-secondary-composer])');
  if (!area || area.classList.contains('ea-minimal-composer')) return;
  const row = area.querySelector(':scope > .chat-input-row');
  const footer = area.querySelector(':scope > .agent-toggle');
  const send = area.querySelector('#send-btn');
  if (!row || !footer || !send) return;
  const moved = [];
  const remember = (element) => { const marker = document.createComment('composer-control'); element.before(marker); moved.push([element, marker]); };
  area.classList.add('ea-minimal-composer');
  // Move the paperclip and shield as one group so the switcher cannot split them.
  const attachments = row.querySelector('.chat-attachment-controls');
  if (attachments) { remember(attachments); footer.prepend(attachments); }
  const voice = row.querySelector('#chat-voice-btn');
  if (voice) { remember(voice); footer.appendChild(voice); }
  remember(send); footer.appendChild(send);
  const dock = document.getElementById('chat-new-context-dock');
  if (dock && area.parentElement) { remember(dock); area.after(dock); dock.classList.add('ea-composer-caption'); }
  restore = () => {
    for (const [element, marker] of moved) marker.replaceWith(element);
    dock?.classList.remove('ea-composer-caption'); area.classList.remove('ea-minimal-composer');
  };
}
