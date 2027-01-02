// Markup for a harness request (approval or question) on Prometheus's own ask card.
// Loaded only when a harness actually asks something, so ordinary chats do not carry it.
//
// Buttons carry only data-ea-option (never data-pm-approval-* or onclick), so Prometheus's own
// approval handlers never fire for it: the answer goes to that agent alone.
import { askButton, renderAskCard } from '../features/approvals/ask-card.js';
import { askDockSlot } from '../features/approvals/ask-dock.js';
import { questionHead, questionKey, questionWrite } from '../features/chat/questions/question-ask.js';
import { agentName, esc } from './external-agent-ui.js';

/** Class for the card element itself. */
export const cardClass = () => 'ea-harness-card';

const ERROR = '<p class="ask-error ea-card-error" role="status" hidden></p>';

function questionHtml(req, q, only) {
  const options = Array.isArray(q.options) ? q.options : [];
  const body = options.length
    ? `<div class="ask-opts">${options.map((o, i) => `<label class="ask-opt"><input type="${q.multi ? 'checkbox' : 'radio'}" name="ea-q-${esc(req.requestId)}-${esc(q.id)}" value="${esc(o.id)}">${questionKey(i)}<span>${esc(o.label)}</span></label>`).join('')}</div>`
    : only ? '' : `<label class="ask-field"><input type="text" data-ea-q="${esc(q.id)}" autocomplete="off" placeholder="Type your answer" aria-label="${esc(q.prompt)}"></label>`;
  return `<div class="ask-block" data-ea-qid="${esc(q.id)}">${only ? '' : `<div class="ask-title">${esc(q.prompt)}</div>`}${body}</div>`;
}

const ASKS = { file_change: 'change these files', permissions: 'have this access', plan: 'follow this plan' };

export function cardHtml(req) {
  const d = req.detail || {};
  const name = agentName(req.agentId);
  const files = (Array.isArray(d.files) ? d.files : []).join('\n');
  const grants = Array.isArray(d.grants) ? d.grants : [];
  const questions = Array.isArray(d.questions) ? d.questions : [];
  const asking = req.kind === 'question';
  const only = questions.length === 1 ? questions[0] : null;
  const reason = String(d.reason || '');

  const options = (req.options || []).map((o) => ({ ...o, attrs: `data-ea-option="${esc(o.id)}"` }));
  const take = (...kinds) => options.find((o) => kinds.includes(o.kind));

  if (asking) {
    const send = take('answer', 'allow_once');
    const leave = take('cancel') || take('deny');
    const refuse = take('deny');
    const labelId = `ea-h-${req.requestId}`;
    const typed = only && !only.options?.length;
    return `<div class="ask-from">${esc(name)}</div><section class="ask-card" aria-labelledby="${esc(labelId)}">`
      + questionHead({ label: only?.prompt || reason || req.title || 'It has a question', labelId, close: leave?.attrs || 'hidden' })
      + (only && reason ? `<div class="ask-note">${esc(reason)}</div>` : '')
      + (d.command ? `<pre class="ask-code">${esc(d.command)}</pre>` : '')
      + questions.map((q) => questionHtml(req, q, !!only)).join('') + ERROR
      + `<div class="ask-foot">${typed ? questionWrite(`<textarea class="pq-write-input" data-ea-q="${esc(only.id)}" rows="1" placeholder="Type your answer" aria-label="${esc(only.prompt)}"></textarea>`) : ''}`
      + (refuse && refuse !== leave ? askButton({ label: refuse.label, attrs: refuse.attrs }, 'no') : '')
      + (send ? askButton({ label: questions.length ? 'Submit' : send.label, waiting: !!questions.length, attrs: `${send.attrs}${questions.length ? ' data-ea-send disabled' : ''}` }, 'yes') : '')
      + '</div></section>';
  }

  const yes = take('allow_once');
  const no = take('deny') || take('cancel');
  const rest = options.filter((o) => o !== yes && o !== no).map((o) => ({ label: o.kind === 'allow_session' ? 'Allow for this session' : o.label, attrs: o.attrs }));
  const ask = d.command ? 'run this' : req.kind === 'permissions' && !grants.length ? 'do this' : ASKS[req.kind] || 'do this';
  // Codex names the kind of request; other agents name the action itself, which is what matters.
  const says = ask === 'do this' ? String(req.title || '').replace(new RegExp(`^${name}:?\\s*`, 'i'), '') : '';

  return renderAskCard({
    id: `agent:${req.requestId}`, title: `Let ${name} ${ask}?`, note: says,
    code: d.command || (req.kind === 'file_change' ? files : '') || (grants.length ? '' : reason),
    body: (grants.length ? `<pre class="ea-card-grants">${esc(grants.join('\n'))}</pre>` : '') + ERROR,
    rows: [
      ['Why', d.command || files || grants.length ? reason : ''],
      ['Folder', d.cwd], ['Files', req.kind === 'file_change' && !d.command ? '' : files], ['Changes', d.preview],
    ].filter(([, value]) => value),
    actions: rest,
    deny: no && { label: 'Deny', attrs: no.attrs },
    allow: yes && { label: 'Allow', attrs: yes.attrs },
  });
}

/** Submit waits for an answer. */
export function wireCard(el) {
  const send = el.querySelector('[data-ea-send]');
  if (!send) return;
  el.addEventListener('input', () => {
    send.disabled = ![...el.querySelectorAll('input, textarea')].some((field) => (/^(?:radio|checkbox)$/.test(field.type) ? field.checked : field.value.trim()));
    send.classList.toggle('is-waiting', send.disabled);
  });
}

export function missingHtml(name) {
  return renderAskCard({
    id: 'agent-missing', title: `Start a new ${name} session?`, note: 'The last one ended. Your chat stays here.', body: ERROR,
    deny: { label: 'Not now', attrs: 'data-ea-recovery="later"' }, allow: { label: 'Start', attrs: 'data-ea-recovery="start"' },
  });
}

/** With the message box when a chat is on screen, else a fixed corner. Re-resolved on every show. */
export function cardHost() {
  const slot = askDockSlot('agent');
  if (slot) return slot;
  let host = document.getElementById('ea-request-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'ea-request-host';
    host.className = 'ea-request-host ask-box';
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  return host;
}
