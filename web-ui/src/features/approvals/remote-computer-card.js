import { escHtml } from '../../utils.js';

/** Card text for another computer, or null for every other approval. */
export function remoteComputerCard(approval) {
  const card = approval?.approvalKind === 'remote_computer' ? approval.remoteComputer : null;
  if (!card) return null;
  return {
    title: String(card.title || 'Another computer'),
    summary: String(card.summary || ''),
    detail: String(card.detail || ''),
    label: { join: 'Check code', chat: 'First command' }[card.type] || 'Command',
    facts: (Array.isArray(card.facts) ? card.facts : []).map(String),
    files: (Array.isArray(card.files) ? card.files : []).map(String),
  };
}

/** Everything the owner says yes to, never shortened. Every desktop approval card shows this. */
export function renderRemoteComputerDetails(remote) {
  return `<div class="chat-approval-scope"><span>${escHtml(remote.label)}</span></div><pre class="chat-approval-command">${escHtml(remote.detail)}</pre>
    <ul class="chat-approval-plan">${remote.facts.map((fact) => `<li>${escHtml(fact)}</li>`).join('')}</ul>
    ${remote.files.length ? `<details class="chat-approval-technical"><summary>Files sent</summary><pre class="chat-approval-command">${escHtml(remote.files.join('\n'))}</pre></details>` : ''}`;
}
