import { decodeCardData, esc, ICON, replyMessageKey, sendCardFollowUp } from './card-utils.js';

// Unlike a quiz these are unsent conversation drafts. Keep them in this page,
// never in the card-id-only localStorage cache or the assistant's history.
const drafts = new Map();
const mounted = new WeakMap();

export function forgetReplyDrafts(sessionId) {
  for (const [key, draft] of drafts) if (draft.sessionId === sessionId) drafts.delete(key);
}

function ownerOf(box) {
  const row = box.closest('[data-reply-session]');
  const pane = row?.closest('#pm-mobile-side-thread, #pm-chat-thread, #side-chat-messages, #chat-messages');
  if (!pane || row.closest('.background-agent-side-pane, [data-streaming="1"], [data-live-stream-body]')) return null;
  const { replySession: sessionId, replyMessage: messageId, replyGateway: gatewayId } = row.dataset;
  const side = pane.id === 'pm-mobile-side-thread' || pane.id === 'side-chat-messages';
  const mobile = pane.id.startsWith('pm-');
  const key = JSON.stringify([gatewayId, sessionId, messageId, box.parentElement.dataset.pcId]);
  function latest() {
    if (!row.isConnected || !pane.contains(box) || pane.closest('[inert]')) return null;
    let history;
    if (mobile) {
      if (!gatewayId || gatewayId !== window.__pmMobileActiveGatewayId) return null;
      if (side) history = pane.replyHistory?.(sessionId);
      else if (sessionId === window.__pmChat?.activeSessionId) history = window.__pmChat.threads?.[sessionId];
    } else if (side) {
      if (!window.sideChatSplitOpen || window.activeSideChatId !== sessionId
        || pane.closest('[data-chat-pane-key]')?.dataset.chatPaneKey !== `side:${sessionId}`) return null;
      history = window.chatSessions?.find(s => s.id === sessionId)?.history;
    } else if (sessionId === window.activeChatSessionId) history = window.chatHistory;
    return history?.at(-1);
  }
  function current(last = latest()) {
    return document.documentElement.dataset.chatFollowups !== 'hide' && !!last
      && ['ai', 'assistant'].includes(last.role) && !last.streaming && replyMessageKey(last) === messageId;
  }
  return { sessionId, gatewayId, side, key, messageId, current, latest };
}

const button = (action, label, cls = 'link', attributes = '') =>
  `<button type="button" class="pc-q-${cls}" data-pc-act="reply-${action}" ${attributes}>${label}</button>`;
const back = button('back', ICON.arrowL + 'Back');
const dismiss = button('dismiss', '×', 'dismiss', 'aria-label="Dismiss questions" title="Dismiss questions"');

function summary(questions) {
  return `<details><summary>${questions.length === 1 ? 'Question' : 'Questions'}</summary>${questions.map(q => `<div>${esc(q.text)}</div>`).join('')}</details>`;
}

function paint(box, view, focus = false) {
  const { questions, draft } = view;
  const { step, picks, pending, error } = draft;
  const multi = questions.length > 1;
  const q = questions[step];
  box.dataset.state = draft.dismissed ? 'dismissed' : 'active';
  box.hidden = false;
  const group = (title, html) => `<div role="group" aria-label="${esc(title)}">${html}</div>`;
  if (draft.dismissed) {
    box.innerHTML = summary(questions);
  } else if (q) {
    const marks = questions.map((_, i) => `<i class="${i === step ? 'current' : i < step ? 'done' : ''}"></i>`).join('');
    const progress = multi ? `<div class="pc-q-bar"><span class="pc-q-position"><span aria-hidden="true">${marks}</span>${step + 1} of ${questions.length}</span>${step ? back : dismiss}</div>` : '';
    const choices = q.choices.map(({ label }, i) => button('pick', esc(label), 'choice',
      `data-k="${i}" ${multi ? `aria-pressed="${picks[step] === i}"` : ''}`)).join('');
    box.innerHTML = group(q.text, `${progress}<div class="pc-q-ask" tabindex="-1">${esc(q.text)}${multi ? '' : dismiss}</div><div class="pc-q-options">${choices}</div>`);
  } else {
    const composed = questions.map((question, i) => question.choices[picks[i]].reply).join(' ');
    const text = draft.edited ?? composed;
    const rebuild = draft.edited != null && draft.basedOn !== composed ? button('rebuild', 'Use new answers') : '';
    box.innerHTML = group('Your reply', `<div class="pc-q-bar pc-q-review"><strong tabindex="-1">Your reply</strong>${button('edit', 'Edit')}</div>
      <textarea rows="1" class="pc-q-preview" aria-label="Your reply" dir="auto"></textarea>
      <div class="pc-q-command" role="alert" hidden>Use the chat composer for commands.</div>
      <div class="pc-q-bar pc-q-end">${back}${rebuild}${button('send', 'Send reply ↑', 'send')}</div>`);
    const field = box.querySelector('textarea');
    field.value = text;
    field.oninput = () => { draft.edited = field.value; draft.basedOn = composed; resize(); };
    function resize() {
      field.style.height = 'auto';
      field.style.height = `${field.scrollHeight}px`;
      const command = field.value.trimStart().startsWith('/');
      box.querySelector('.pc-q-command').hidden = !command;
      box.querySelector('.pc-q-send').disabled = !field.value.trim() || command;
    }
    resize();
  }
  box.parentElement.querySelectorAll('.pc-followup').forEach(btn => { btn.disabled = !!pending; });
  if (pending) box.querySelectorAll('button, textarea').forEach(control => { control.disabled = true; });
  if (error) box.insertAdjacentHTML('beforeend', '<div role="alert">Not sent. Try again when this chat is ready.</div>');
  if (focus) box.querySelector('.pc-q-ask, strong')?.focus({ preventScroll: true });
}

export function hydrateReplyQuestions(root) {
  root.querySelectorAll?.('.pc-questions').forEach(box => {
    const owner = ownerOf(box);
    if (!owner) return; // Never activate a streaming, user-authored or detached copy.
    const previous = mounted.get(box);
    const questions = previous?.questions || decodeCardData(box);
    if (!questions?.length) return;
    let draft = drafts.get(owner.key);
    const last = owner.latest();
    const active = owner.current(last);
    // The chat is briefly unreadable (drawer open, reconnecting): keep what is shown.
    if (!last && previous) return;
    // Navigation, a hidden footer or a detached pane is not a new message.
    if (last && !draft?.pending && replyMessageKey(last) !== owner.messageId) drafts.delete(owner.key);
    if (!active || draft?.retired) {
      if (box.dataset.state !== 'history') {
        // The chat moved on: an optional question leaves no unanswered stub.
        box.dataset.state = 'history';
        box.hidden = true;
        box.innerHTML = '';
        mounted.delete(box);
      }
      return;
    }
    if (!draft) {
      draft = { sessionId: owner.sessionId, step: 0, picks: [] };
      drafts.set(owner.key, draft);
    }
    if (!box.hidden && previous?.draft === draft && previous.version === draft.version && previous.owner.current(last)) return;
    const view = { questions, draft, owner, version: draft.version };
    mounted.set(box, view);
    paint(box, view);
  });
}

function submit(view, text) {
  const { owner, draft } = view;
  if (!text.trim() || text.trimStart().startsWith('/') || draft.pending || !owner.current()) return;
  // Retry the *same* message with the original transport id, never a changed edit.
  const attempt = { ...owner, clientRequestId: draft.retry?.text === text ? draft.retry.clientRequestId : undefined };
  draft.pending = attempt;
  draft.error = false;
  draft.version = (draft.version || 0) + 1;
  hydrateReplyQuestions(document);
  const finish = accepted => {
    if (draft.pending !== attempt || drafts.get(owner.key) !== draft) return;
    if (accepted) drafts.set(owner.key, { sessionId: owner.sessionId, retired: true });
    else {
      draft.pending = null;
      draft.error = true;
      draft.retry = { text, clientRequestId: attempt.clientRequestId };
      draft.version++;
    }
    hydrateReplyQuestions(document);
  };
  if (!sendCardFollowUp(text, () => finish(true), attempt, () => finish(false))) finish(false);
}

export function handleReplyAction(box, btn, action) {
  const view = mounted.get(box);
  if (!view || btn.disabled) return;
  const { owner, draft, questions } = view;
  if (!owner.current() || draft.pending || drafts.get(owner.key) !== draft) return;
  if (action === 'send') return submit(view, btn.dataset.prompt);
  if (action === 'reply-send') return submit(view, box.querySelector('textarea').value);
  if (action === 'reply-edit') {
    const field = box.querySelector('textarea');
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    return;
  }
  if (action === 'reply-dismiss') {
    // Drop the question draft, not the independent suggestions on this turn.
    drafts.set(owner.key, { sessionId: owner.sessionId, dismissed: true });
    hydrateReplyQuestions(document);
    return;
  }
  if (action === 'reply-pick') {
    const index = Number(btn.dataset.k);
    if (questions.length === 1) return submit(view, questions[0].choices[index].label);
    draft.picks[draft.step++] = index;
  } else if (action === 'reply-back') draft.step--;
  else if (action === 'reply-rebuild') delete draft.edited;
  else return;
  draft.error = false;
  draft.version = (draft.version || 0) + 1;
  view.version = draft.version;
  paint(box, view, true);
}
