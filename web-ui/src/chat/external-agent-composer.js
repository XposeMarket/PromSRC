// Desktop connected-agent layout: move the native controls, keeping their handlers.
let restore = null;
export function mountMinimalAgentComposer(enabled) {
  if (!enabled) { restore?.(); restore = null; return; }
  const area = document.querySelector('#chat-view .chat-input-area');
  if (!area || area.classList.contains('ea-minimal-composer')) return;
  const row = area.querySelector('.chat-input-row');
  const footer = area.querySelector('.agent-toggle');
  const send = document.getElementById('send-btn');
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
  const captionComputer = document.createElement('span');
  captionComputer.className = 'ea-caption-computer';
  captionComputer.title = 'Agents run on this gateway computer';
  captionComputer.innerHTML = '<span aria-hidden="true">·</span><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg><span>This PC</span>';
  if (dock && area.parentElement) { remember(dock); area.after(dock); dock.classList.add('ea-composer-caption'); dock.appendChild(captionComputer); }
  restore = () => {
    for (const [element, marker] of moved) marker.replaceWith(element);
    captionComputer.remove(); dock?.classList.remove('ea-composer-caption'); area.classList.remove('ea-minimal-composer');
  };
}
