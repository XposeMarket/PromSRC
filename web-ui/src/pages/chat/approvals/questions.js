// Question cards: render, answer, step and restore.
import { api } from '../../../api.js';
import { showToast } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { normalizeQuestionRecord } from '../../../features/chat/questions/question-model.js';
import { markLoginOpened } from '../../../features/chat/questions/question-submit.js';
import { paintAskHost } from '../../../features/approvals/ask-card.js';
import { pendingApprovalsForSession, renderInlineApprovalRequest } from './approvals.js';
import {
  desktopQuestionNavTarget, prepareDesktopQuestionOptionChange, renderDesktopQuestionCard,
} from '../../../features/chat/questions/desktop-question-view.js';
import { encodeInlineJsString } from '../shared.js';
import { desktopChatRuntime, desktopQuestionController } from '../runtime.js';
import { openBrowserCanvasSurface } from '../browser/surface.js';
import { getChatSessionById } from '../session/session-store.js';
import { captureQuestionDraftState, restoreQuestionDraftState } from '../messages/timeline.js';
import { clearChatComposerAfterSend } from '../composer/slash-commands.js';
import { updateDesktopComposerSendButton } from '../composer/composer-input.js';
import { pendingChatFiles } from '../composer/attachments.js';

// Pending question answers live in the composer popover, which is rebuilt as
// the stream updates. Keep the step and partial answers outside that DOM so a
// stream repaint cannot move the user back to the first question or discard
// answers from earlier steps.
export const desktopQuestionDrafts = new Map();


// The pending Prometheus question is owned by the composer popover. Keeping a
// single surface above the composer prevents streaming/history rebuilds from
// moving the question around or rendering duplicate copies.
export function findPendingPrometheusQuestionForSession(sessionId) {
  const runtime = desktopChatRuntime(sessionId);
  const runtimeQuestions = [...(runtime?.snapshot?.questions || [])];
  const runtimeQuestion = runtimeQuestions
    .reverse()
    .find((question) => ['pending', 'submitting'].includes(String(question?.status || 'pending').toLowerCase()));
  // Keep the existing actionable desktop host visible while the controller
  // records the in-flight transition in ChatRuntime.questions.
  if (runtimeQuestion?.status === 'submitting') return { ...runtimeQuestion, status: 'pending' };
  if (runtimeQuestion) return runtimeQuestion;
  if (runtimeQuestions.length || Number(runtime?.snapshot?.history?.revision || 0) > 0) return null;
  const sess = getChatSessionById(sessionId);
  if (!sess || !Array.isArray(sess.history)) return null;
  for (let i = sess.history.length - 1; i >= 0; i--) {
    const q = sess.history[i]?.questionRequest;
    if (q && String(q.status || 'pending').toLowerCase() === 'pending') return q;
  }
  return null;
}

function renderStreamingPrometheusQuestionHtml(sessionId) {
  // Retained as a no-op for callers from older render paths.
  return '';
}

function desktopQuestionStepIndex(question, state = null) {
  const total = Array.isArray(question?.questions) ? question.questions.length : 0;
  if (!total) return 0;
  const draft = state || desktopQuestionDrafts.get(String(question?.id || '').trim());
  const raw = draft?.index ?? question?.currentIndex;
  return Number.isFinite(Number(raw))
    ? Math.max(0, Math.min(total - 1, Math.floor(Number(raw))))
    : 0;
}

function rememberDesktopQuestionPayload(question, payload, index) {
  const qid = String(question?.id || '').trim();
  if (!qid || !payload) return null;
  const previous = desktopQuestionDrafts.get(qid) || {};
  const state = {
    ...previous,
    index: desktopQuestionStepIndex(question, { index }),
    maxIndex: Math.max(Number(previous.maxIndex) || 0, desktopQuestionStepIndex(question, { index })),
    checked: Array.isArray(previous.checked) ? previous.checked.slice() : [],
    texts: { ...(previous.texts || {}) },
    others: { ...(previous.others || {}) },
    general: String(payload.generalOther || '').trim(),
    composeTarget: previous.composeTarget || '',
    focus: previous.focus || null,
  };
  (payload.answers || []).forEach((answer) => {
    const aid = String(answer?.id || '').trim();
    if (!aid) return;
    const prefix = `${aid}::`;
    state.checked = state.checked.filter((value) => !String(value || '').startsWith(prefix));
    (Array.isArray(answer.selected) ? answer.selected : []).forEach((value) => {
      const clean = String(value || '').trim();
      if (clean) state.checked.push(`${prefix}${clean}`);
    });
    state.texts[aid] = String(answer.text || '');
    state.others[aid] = {
      ...(state.others[aid] || {}),
      value: String(answer.other || ''),
    };
  });
  desktopQuestionDrafts.set(qid, state);
  return state;
}

function saveDesktopQuestionDraftFromCard(question, root) {
  const captured = captureQuestionDraftState(root);
  return captured[String(question?.id || '').trim()] || desktopQuestionDrafts.get(String(question?.id || '').trim()) || null;
}

function syncDesktopQuestionCardAfterStep(question, payload, nextIndex, sessionId, root) {
  const state = rememberDesktopQuestionPayload(question, payload, nextIndex);
  const taskCard = root?.closest?.('.bgt-ny-entry') ? root : null;
  if (taskCard) {
    taskCard.outerHTML = renderInlinePrometheusQuestion({ ...question, currentIndex: nextIndex });
    syncDesktopQuestionComposerPopover(sessionId || question?.sessionId || window.activeChatSessionId);
    restoreQuestionDraftState(state ? { [question.id]: state } : {});
    return;
  }
  syncDesktopQuestionComposerPopover(sessionId || question?.sessionId || window.activeChatSessionId);
  restoreQuestionDraftState(state ? { [question.id]: state } : {});
}

export function syncDesktopQuestionComposerPopover(sessionId = window.activeChatSessionId) {
  const host = document.getElementById('chat-question-popover');
  if (!host) return;
  // An approval goes first: the run is already stopped on it. One card at a time.
  const approvals = pendingApprovalsForSession(sessionId);
  if (approvals.length) {
    captureQuestionDraftState();
    const count = approvals.length > 1 ? `1 of ${approvals.length}` : '';
    paintAskHost(host, approvals[0].id, renderInlineApprovalRequest(approvals[0], { count }));
    host.style.display = 'block';
    host.removeAttribute('data-question-id');
    if (typeof updateDesktopComposerSendButton === 'function') updateDesktopComposerSendButton();
    return;
  }
  const question = findPendingPrometheusQuestionForSession(sessionId);
  if (!question) {
    host.style.display = 'none';
    host.innerHTML = '';
    host.__askMarkup = host.__askId = '';
    host.removeAttribute('data-question-id');
    if (typeof updateDesktopComposerSendButton === 'function') updateDesktopComposerSendButton();
    return;
  }
  const qid = String(question.id || '').trim();
  const draft = desktopQuestionDrafts.get(qid) || null;
  const currentIndex = desktopQuestionStepIndex(question, draft);
  const markup = renderInlinePrometheusQuestion({ ...question, currentIndex });
  // Stream repaints call this every tick. An unchanged card keeps its DOM, so
  // hover, focus, caret and live selections are never rebuilt underneath the user.
  if (paintAskHost(host, `${qid}:${currentIndex}`, markup)) {
    if (draft) restoreQuestionDraftState({ [qid]: { ...draft, index: currentIndex } });
  }
  host.style.display = 'block';
  host.setAttribute('data-question-id', qid);
  if (typeof updateDesktopComposerSendButton === 'function') updateDesktopComposerSendButton();
}

export function hasPendingPrometheusQuestion(sessionId = window.activeChatSessionId) {
  const question = findPendingPrometheusQuestionForSession(sessionId);
  return !!question && String(question.status || 'pending').toLowerCase() === 'pending';
}

export async function submitPendingPrometheusQuestionFromComposer(message, input) {
  const clean = String(message || '').trim();
  if (!input || (Array.isArray(pendingChatFiles) && pendingChatFiles.length)) return false;
  const question = findPendingPrometheusQuestionForSession(window.activeChatSessionId);
  if (!question || String(question.status || 'pending').toLowerCase() !== 'pending') return false;
  const submitted = await submitInlinePrometheusQuestion(question.id, { composerText: clean });
  if (submitted !== true) return false;
  clearChatComposerAfterSend(input);
  return true;
}

export function cssEscapeValue(value) {
  const raw = String(value || '');
  if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(raw);
  return raw.replace(/["\\\]\[]/g, '\\$&');
}

// Markup lives in features/chat/questions/desktop-question-view.js; this
// wrapper resolves the active step and the furthest step reached from drafts.
export function renderInlinePrometheusQuestion(item, options = {}) {
  if (!item || !item.id) return '';
  const question = normalizeQuestionRecord(item);
  if (!question.id) return '';
  const draft = desktopQuestionDrafts.get(question.id);
  const requestedIndex = options.currentIndex ?? item.currentIndex ?? draft?.index;
  const currentIndex = desktopQuestionStepIndex(question, { index: requestedIndex });
  const maxIndex = Math.max(currentIndex, Number(options.maxIndex ?? item.maxIndex ?? draft?.maxIndex) || 0);
  return renderDesktopQuestionCard(question, { currentIndex, maxIndex, js: encodeInlineJsString });
}

// Login handoff: the agent parked its in-app browser on a login page. On desktop
// that browser is the native panel, so just bring it up for the user.
async function openDesktopLoginHandoff(id, el = null) {
  const card = findDesktopQuestionCard(id, el);
  try {
    await openBrowserCanvasSurface();
    markLoginOpened(id);
    const record = desktopQuestionController.findQuestion(id)?.record;
    if (card?.closest('#chat-question-popover')) syncDesktopQuestionComposerPopover();
    else if (card && record) card.outerHTML = renderInlinePrometheusQuestion(record);
  } catch (err) {
    showToast(`Could not open the browser: ${err?.message || err}`, 'error');
  }
}

/** A card with two buttons: the button is the answer. */
export async function answerInlinePrometheusQuestion(id, optionIndex, el, sessionId) {
  const card = findDesktopQuestionCard(id, el);
  const input = card?.querySelectorAll('[data-question-compose-id] input')[optionIndex];
  if (!input) return false;
  input.checked = true;
  captureQuestionDraftState(card);
  return submitInlinePrometheusQuestion(id, { sessionId, cardRoot: card });
}
window.answerInlinePrometheusQuestion = answerInlinePrometheusQuestion;
window.openDesktopLoginHandoff = openDesktopLoginHandoff;

// Radios cannot be cleared natively. Arm on the row's mousedown and act on the
// input's click: on a click-to-advance step a second click advances again,
// otherwise it clears the selection.
export function toggleQuestionRadio(inputId) {
  try {
    const el = document.getElementById(inputId);
    if (!el || el.type !== 'radio' || !el.checked) return;
    const armedAt = Date.now();
    el.addEventListener('click', () => {
      if (!el.isConnected || Date.now() - armedAt > 1500) return;
      if (el.closest('.chat-question-card')?.getAttribute('data-question-auto-advance') !== '1') el.checked = false;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, { once: true });
  } catch {}
}

function desktopQuestionAnswerFromDraft(state, questionId) {
  const prefix = `${String(questionId || '').trim()}::`;
  const selected = (state?.checked || [])
    .map((value) => String(value || ''))
    .filter((value) => value.startsWith(prefix))
    .map((value) => value.slice(prefix.length).trim())
    .filter(Boolean);
  return {
    selected,
    text: String(state?.texts?.[questionId] || '').trim(),
    other: String(state?.others?.[questionId]?.value || '').trim(),
  };
}

function collectPrometheusQuestionAnswers(question, cardRoot) {
  const card = cardRoot || document.querySelector(`#chat-question-popover .chat-question-card[data-question-id="${cssEscapeValue(question.id)}"]`)
    || document.querySelector(`[data-question-id="${cssEscapeValue(question.id)}"]`);
  if (!card) return { answers: [], generalOther: '' };
  const state = saveDesktopQuestionDraftFromCard(question, card) || {};
  const answers = question.questions.map((q) => {
    const block = card.querySelector(`[data-question-compose-id="${cssEscapeValue(q.id)}"]`);
    const draft = desktopQuestionAnswerFromDraft(state, q.id);
    const checked = block
      ? Array.from(block.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked'))
        .map((input) => String(input.value || '').trim())
        .filter(Boolean)
      : draft.selected;
    const textEl = block?.querySelector(`[data-question-text="${cssEscapeValue(q.id)}"]`);
    const otherEl = block?.querySelector(`[data-question-other="${cssEscapeValue(q.id)}"]`);
    const text = textEl ? String(textEl.value || '').trim() : draft.text;
    const other = otherEl ? String(otherEl.value || '').trim() : draft.other;
    return { id: q.id, label: q.label, mode: q.mode, selected: q.mode === 'single_select' ? checked.slice(0, 1) : checked, text, other };
  });
  const generalOther = String(card.querySelector('[data-question-general-other="1"]')?.value || state.general || '').trim();
  return { answers, generalOther };
}

function findDesktopQuestionCard(questionId, el = null) {
  const own = el?.closest?.('.chat-question-card');
  if (own?.isConnected) return own;
  const selector = `.chat-question-card[data-question-id="${cssEscapeValue(questionId)}"]`;
  return document.querySelector(`#chat-question-popover ${selector}`) || document.querySelector(selector);
}

// Single-question cards and the last step of a multi-question card only
// select; Submit sends. Earlier single-select steps advance on click.
export async function handleDesktopQuestionOptionChange(questionId, itemId, mode, input = null) {
  const card = findDesktopQuestionCard(questionId, input);
  if (!card) return;
  const advance = prepareDesktopQuestionOptionChange(card, itemId, mode);
  captureQuestionDraftState(card);
  if (!advance) return;
  const stepIndex = Number(card.getAttribute('data-question-current-index')) || 0;
  // Let the selected row register before the next step replaces it.
  await new Promise((resolve) => setTimeout(resolve, 140));
  const live = findDesktopQuestionCard(questionId, card);
  if (!live || Number(live.getAttribute('data-question-current-index')) !== stepIndex) return;
  if (!live.querySelector(`input[data-question-id="${cssEscapeValue(itemId)}"]:checked`)) return;
  await submitInlinePrometheusQuestion(questionId, {
    cardRoot: live,
    stepIndex,
    advanceStep: true,
    autoAdvance: true,
  });
}

// Back/forward arrows move between steps the user has already reached. Answers
// for every step live in desktopQuestionDrafts, so nothing is lost.
export function navigateInlinePrometheusQuestion(id, delta, el = null) {
  const qid = String(id || '').trim();
  const card = findDesktopQuestionCard(qid, el);
  const next = desktopQuestionNavTarget(card, delta);
  if (!card || next < 0) return false;
  const captured = captureQuestionDraftState(card)[qid] || desktopQuestionDrafts.get(qid) || {};
  const maxIndex = Math.max(Number(captured.maxIndex) || 0, Number(card.getAttribute('data-question-max-index')) || 0, next);
  const state = { ...captured, index: next, maxIndex, focus: null, composeTarget: '' };
  desktopQuestionDrafts.set(qid, state);
  let fresh = null;
  if (card.closest('#chat-question-popover')) {
    syncDesktopQuestionComposerPopover(window.activeChatSessionId);
    fresh = findDesktopQuestionCard(qid);
  } else {
    const record = desktopQuestionController.findQuestion(qid)?.record;
    if (!record) return false;
    const holder = document.createElement('div');
    holder.innerHTML = renderInlinePrometheusQuestion({ ...record, currentIndex: next, maxIndex });
    fresh = holder.firstElementChild;
    if (!fresh) return false;
    card.replaceWith(fresh);
  }
  restoreQuestionDraftState({ [qid]: state }, fresh);
  const direction = Number(delta) < 0 ? 'prev' : 'next';
  const focusTarget = fresh?.querySelector(`[data-question-nav="${direction}"]:not(:disabled)`)
    || fresh?.querySelector('.ask-opt input:checked')
    || fresh?.querySelector('[data-question-nav]:not(:disabled)')
    || fresh?.querySelector('.ask-opt input, .pq-write-input');
  try { focusTarget?.focus({ preventScroll: true }); } catch {}
  return true;
}

export function focusPrometheusQuestionComposer() {
  // Validation lands on the card's own answer controls first.
  const card = document.querySelector('#chat-question-popover .chat-question-card-pending');
  const input = card?.querySelector('.ask-opt input, .pq-write-input') || document.getElementById('chat-input');
  if (!input) return;
  try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
}

export function upsertInlinePrometheusQuestion(questionInput, options = {}) {
  return desktopQuestionController.upsert(questionInput, options).accepted;
}

function updateInlinePrometheusQuestionStatus(event = {}, status = '') {
  return desktopQuestionController.transition(event, status);
}

export async function submitInlinePrometheusQuestion(id, options = {}) {
  const cardRoot = options.cardRoot || null;
  const local = desktopQuestionController.findQuestion(id, options.sessionId);
  const localQuestion = local?.record ? normalizeQuestionRecord(local.record) : null;
  // The card that was clicked is the authority for its step; drafts can lag a
  // Tasks card or a just-navigated popover.
  const cardIndex = Number(cardRoot?.getAttribute?.('data-question-current-index'));
  const currentIndex = cardRoot?.isConnected && Number.isFinite(cardIndex)
    ? cardIndex
    : (localQuestion ? desktopQuestionStepIndex(localQuestion) : 0);
  const submitOptions = {
    ...options,
    stepIndex: options.stepIndex === undefined ? currentIndex : options.stepIndex,
    advanceStep: options.advanceStep !== false,
    onStepAdvance: options.onStepAdvance || ((details) => {
      syncDesktopQuestionCardAfterStep(details.question, details.payload, details.nextIndex, details.sessionId, cardRoot);
    }),
  };
  const result = await desktopQuestionController.submit(id, {
    ...submitOptions,
    readAnswers: (question) => collectPrometheusQuestionAnswers(question, cardRoot),
    getComposerTarget: (question) => {
      const card = document.querySelector(`[data-question-id="${cssEscapeValue(question.id)}"]`);
      return String(card?.getAttribute('data-question-compose-target') || '').trim();
    },
    projectSubmitting: false,
  });
  if (result.reason === 'missing' || result.reason === 'missing_id') {
    showToast('Question missing', 'Could not load the pending question.', 'error');
    return false;
  }
  return result.ok === true;
}

export async function cancelInlinePrometheusQuestion(id, options) {
  const result = await desktopQuestionController.cancel(id, options);
  return result.ok === true;
}

export async function restorePendingInlineQuestionsForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  try {
    const data = await api(`/api/questions?status=pending&sessionId=${encodeURIComponent(sid)}`);
    const questions = Array.isArray(data?.questions) ? data.questions : [];
    for (const question of questions) {
      upsertInlinePrometheusQuestion(question, { create: true });
    }
  } catch (err) {
    console.warn('[ChatPage] could not restore pending questions:', err);
  }
}
window.hasPendingPrometheusQuestion = hasPendingPrometheusQuestion;
window.submitPendingPrometheusQuestionFromComposer = submitPendingPrometheusQuestionFromComposer;

['question_created', 'question_answered', 'question_cancelled', 'question_expired'].forEach((eventName) => {
  wsEventBus.on(eventName, async (msg) => {
    if (typeof window.loadSessionApprovals === 'function') window.loadSessionApprovals();
    if (eventName === 'question_created') {
      // Insert into the question's OWN session (upsert handles non-active sessions
      // by marking unread) — do not gate on the currently-focused session, or
      // questions from background tasks / subagents never render.
      await desktopQuestionController.ingest(msg, 'pending');
      return;
    }
    const statusByEvent = {
      question_answered: 'answered',
      question_cancelled: 'cancelled',
      question_expired: 'expired',
    };
    updateInlinePrometheusQuestionStatus(msg, statusByEvent[eventName] || '');
  });
});
