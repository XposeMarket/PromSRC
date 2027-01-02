// Question cards: drafts, steps, answers and composer popover.
import { pmToast } from '../mobile-feedback.js';
import { MOBILE_CHAT_SESSION_ID } from '../mobile-api.js';
import { wsEventBus } from '../../ws.js';
import { __pmChat, _getMobileQueuedPrompts, _makeMobileQueuedPrompt, _nowTime, mobileChatRuntimeAdapter } from './state.js';
import { _scheduleMobileThreadCacheSave } from './thread-cache.js';
import { PM_MOBILE_MAX_QUEUED_PROMPTS, _renderMobileQueuedPromptsPanel } from './steer.js';
import { _mergeMobileFileChangeSummaries } from './messages/file-changes.js';
import { _mobileChatRendererInvoke, _renderMobileChatSessionNow } from './renderer-bridge.js';
import { _pmCssEscape } from './approval-copy.js';
import { _getPendingApprovalsForSession, _renderMobileApprovalCard, _wireMobileApprovalActionButton } from './approvals.js';
import { paintAskHost } from '../../features/approvals/ask-card.js';
import { markLoginOpened, syncQuestionSubmit } from '../../features/chat/questions/question-submit.js';

let mobileNormalizeQuestionRecord = null;
export let mobileQuestionController = null;
let mobileQuestionControllerPromise = null;

export function _ensureMobileQuestionController() {
  if (mobileQuestionController) return Promise.resolve(mobileQuestionController);
  if (!mobileQuestionControllerPromise) {
    mobileQuestionControllerPromise = Promise.all([
      import('../../features/chat/questions/question-controller.js'),
      import('../../features/chat/questions/mobile-question-transport.js'),
    ]).then(([questionApi, transportApi]) => {
      mobileNormalizeQuestionRecord = questionApi.normalizeQuestionRecord;
      const mobileQuestionTransport = transportApi.createMobileQuestionTransport({
        request: (...args) => window.api(...args),
        getActiveSessionId: () => __pmChat.activeSessionId,
        setActiveSessionId: (sessionId) => { __pmChat.activeSessionId = String(sessionId || '').trim() || MOBILE_CHAT_SESSION_ID; },
        sendResume: (message, options = {}) => {
          if (typeof window.__pmMobileSendMessage !== 'function') return false;
          window.__pmMobileSendMessage(message, { fromQuestionResume: true, sessionId: options.sessionId });
          return true;
        },
        queueResume: (message, sessionId) => {
          const queue = _getMobileQueuedPrompts(sessionId);
          queue.push(_makeMobileQueuedPrompt(message));
          if (queue.length > PM_MOBILE_MAX_QUEUED_PROMPTS) queue.splice(0, queue.length - PM_MOBILE_MAX_QUEUED_PROMPTS);
          _renderMobileQueuedPromptsPanel(sessionId);
          pmToast('Answer queued a resume message', 'info');
          return true;
        },
      });
      mobileQuestionController = questionApi.createQuestionController({
        runtimeFor: mobileChatRuntimeAdapter.runtimeFor,
        getActiveSessionId: () => __pmChat.activeSessionId,
        getSessionIds: () => Object.keys(__pmChat.threads || {}),
        getLegacyQuestion: (id, preferredSessionId = '') => {
          const sessions = preferredSessionId
            ? [preferredSessionId]
            : Object.keys(__pmChat.threads || {});
          for (const sid of sessions) {
            const thread = __pmChat.threads?.[sid];
            const message = (Array.isArray(thread) ? thread : [])
              .find((item) => String(item?.questionRequest?.id || '') === String(id || ''));
            if (message?.questionRequest) return { sessionId: sid, record: message.questionRequest };
          }
          return null;
        },
        getLegacyQuestionSessionIds: () => Object.keys(__pmChat.threads || {}),
        transport: mobileQuestionTransport,
        projectToLegacy: (details) => _projectMobileQuestionToLegacy(details),
        readAnswers: (question) => _collectMobileQuestionAnswers(question),
        readDraftAnswers: (question) => _mobileQuestionPayloadFromDraft(question, _mobileQuestionDrafts.get(question.id)),
        getComposerTarget: (question) => {
          const card = document.querySelector(`[data-pm-q-card="${_pmCssEscape(question.id)}"]`);
          return String(card?.getAttribute('data-pm-q-compose-target') || '').trim();
        },
        focusComposer: _focusMobileQuestionComposer,
        onValidationMissing: (missing) => {
          const labels = missing.map((item) => item.label).filter(Boolean).slice(0, 3).join('; ');
          pmToast?.({
            key: 'mobile-question-answer-required',
            severity: 'warning',
            title: 'Answer required',
            summary: `Use the composer to answer: ${labels}`,
          });
        },
        onError: (error, details = {}) => {
          const title = details.phase === 'cancel' ? 'Question cancel failed' : 'Question submit failed';
          pmToast?.(`${title}: ${error?.message || error}`, 'error');
        },
      });
      return mobileQuestionController;
    });
  }
  return mobileQuestionControllerPromise;
}

// ── Prometheus questions (mobile) — mirrors the desktop inline question card ──
export const _mobileQuestionDrafts = new Map();

export function _normalizeMobileQuestion(input, extra = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const status = extra.status || source.status;
  if (typeof mobileNormalizeQuestionRecord !== 'function') return status ? { ...source, status } : source;
  return mobileNormalizeQuestionRecord(status ? { ...source, status } : source, extra);
}

export function _renderMobileQuestionCard(...args) { return _mobileChatRendererInvoke('_renderMobileQuestionCard', args); }

function _mobileQuestionToggleOption(btn, mode) {
  if (!btn) return;
  const setSelected = (el, selected) => {
    el.classList.toggle('selected', selected);
    el.setAttribute('aria-pressed', selected ? 'true' : 'false');
  };
  if (mode === 'single_select') {
    // Reclicking the already-selected option deselects it (so the user can
    // clear a single-select answer); otherwise select this one and clear siblings.
    const wasSelected = btn.classList.contains('selected');
    const wrap = btn.parentElement;
    if (wrap) wrap.querySelectorAll('.pm-q-opt.selected').forEach((el) => setSelected(el, false));
    setSelected(btn, !wasSelected);
    // One answer: a picked option replaces what was typed.
    const other = !wasSelected && btn.closest('[data-pm-q]')?.querySelector('[data-pm-q-other]');
    if (other) other.value = '';
  } else {
    setSelected(btn, !btn.classList.contains('selected'));
  }
  _mobileQuestionRememberDraft(btn);
}

/** A card with two buttons: the button is the answer. */
export function _mobileQuestionChoose(btn) {
  const option = [...(btn?.closest('[data-pm-q-card]')?.querySelectorAll('.pm-q-opt') || [])].find((el) => el.dataset.pmQOpt === btn.dataset.pmQChoice);
  if (option && !option.classList.contains('selected')) _mobileQuestionToggleOption(option, 'single_select');
}

function _mobileQuestionOpenLogin(btn, browserSessionId, site) {
  const card = btn?.closest('[data-pm-q-card]');
  const qid = String(card?.dataset.pmQCard || '');
  markLoginOpened(qid);
  window._pmOpenLoginHandoff?.(qid, browserSessionId, site);
  if (card.parentElement?.id === 'pm-mobile-question-popover') _syncMobileQuestionComposerPopover();
}

/** Submit follows the answer, and a long answer grows its field. */
function _syncMobileQuestionControls(card) {
  const block = card?.querySelector('[data-pm-q]');
  if (!block) return;
  const fields = [...block.querySelectorAll('textarea')];
  for (const field of fields) {
    field.style.height = '';
    if (field.scrollHeight > field.clientHeight + 1) field.style.height = `${Math.min(field.scrollHeight, 132)}px`;
  }
  const button = card.querySelector('[data-pm-q-submit]');
  if (button?.getAttribute('aria-busy') === 'true') return;
  syncQuestionSubmit(button, {
    answered: fields.some((field) => field.value.trim()) || !!block.querySelector('.pm-q-opt.selected'),
    required: block.dataset.pmQRequired !== 'false', label: button?.dataset.pmQSubmit,
  });
}

function _clearMobileQuestionValidationToast() {
  try {
    const toast = document.querySelector('#pm-toast-host [data-pm-toast-key="mobile-question-answer-required"]');
    if (!toast) return;
    const host = toast.parentElement;
    toast.remove();
    if (host && !host.childElementCount) {
      host.remove();
      document.querySelector('.pm-toast-priority-active')?.classList.remove('pm-toast-priority-active');
    }
  } catch {}
}

export function _mobileQuestionRememberDraft(el) {
  const card = el?.closest?.('[data-pm-q-card]');
  if (!card) return;
  _clearMobileQuestionValidationToast();
  if (el.matches?.('[data-pm-q-other]') && el.value.trim() && el.closest('[data-pm-q]')?.dataset.pmQMode === 'single_select') {
    el.closest('[data-pm-q]').querySelectorAll('.pm-q-opt.selected').forEach((option) => { option.classList.remove('selected'); option.setAttribute('aria-pressed', 'false'); });
  }
  _syncMobileQuestionControls(card);
  const qid = String(card.getAttribute('data-pm-q-card') || '').trim();
  if (!qid) return;
  const captured = _captureMobileQuestionDraftState(card.parentElement || card);
  if (captured[qid]) _mobileQuestionDrafts.set(qid, captured[qid]);
}

// ChatRuntime.questions is authoritative for question lifecycle state. This is
// the only question-specific write path back into the legacy mobile thread;
// history hydration can seed a runtime record once, but it cannot compete with
// controller transitions after that seed.
// Same-request live row after the last real user row (mirrors
// findMobileQuestionHostRow in mobile-question-rows.js, which stays in the
// lazy chunks; this eager copy keeps the initial Chat slice small).
function _mobileQuestionHostRow(thread, q) {
  // Mirrors findMobileQuestionHostRow in mobile-question-rows.js (same order of
  // checks, same normalization); the parity matrix in the regression test pins it.
  const qid = String(q?.id || q?.questionId || '').trim();
  const qcid = String(q?.clientRequestId || '').trim();
  const hasEntries = (value) => Array.isArray(value) && value.length > 0;
  for (let i = thread.length - 1; i >= 0; i -= 1) {
    const t = thread[i];
    if (t?.role === 'user') { if (/^chat_steer_/i.test(String(t.workflowGroupId || '')) && String(t.workflowPart || '') === 'interruption') continue; return null; }
    if (t?.role !== 'ai') continue;
    if (t._pmFinalReceived === true || t._pmServerAuthoredFinal === true || t._pmAbortAcknowledged === true) return null;
    if (t._steerFrozenTrace === true || String(t.workflowPart || '') === 'before_interruption') continue;
    const otherQ = String(t.questionRequest?.id || '').trim();
    if (otherQ && otherQ !== qid) continue;
    const own = String(t._clientRequestId || '').trim();
    if (qcid && own && qcid !== own) continue;
    if (t.streaming === true || hasEntries(t.liveTraceEntries) || hasEntries(t.processEntries)) return t;
  }
  return null;
}

function _projectMobileQuestionToLegacy({ sessionId, question, options = {} } = {}) {
  const sid = String(sessionId || question?.sessionId || question?.sourceSessionId || '').trim();
  const qid = String(question?.id || question?.questionId || '').trim();
  if (!sid || !qid) return false;
  if (!__pmChat.threads || typeof __pmChat.threads !== 'object') __pmChat.threads = {};
  const status = String(question?.status || 'pending').trim().toLowerCase() || 'pending';
  const terminal = ['answered', 'cancelled', 'expired', 'resolved'].includes(status);
  if (terminal) {
    __pmChat.resolvedQuestionIds[qid] = true;
    let changed = false;
    Object.entries(__pmChat.threads).forEach(([threadSid, thread]) => {
      if (!Array.isArray(thread)) return;
      let threadChanged = false;
      for (let index = thread.length - 1; index >= 0; index -= 1) {
        const message = thread[index];
        if (String(message?.questionRequest?.id || '') !== qid) continue;
        // A question-only compatibility row is not an assistant response.
        // Leaving it behind creates an empty "Worked for 0s" bubble; late
        // background file changes can then attach to that empty row.
        const questionOnly = !String(message?.content || message?.body?.text || '').trim()
          && !message?.streaming
          && !(Array.isArray(message?.processEntries) && message.processEntries.length)
          && !(Array.isArray(message?.liveTraceEntries) && message.liveTraceEntries.length)
          && !(Array.isArray(message?.richArtifacts) && message.richArtifacts.length);
        if (questionOnly) {
          const preceding = [...thread.slice(0, index)].reverse().find((turn) => turn?.role === 'ai' && !turn.questionRequest);
          if (message.fileChanges && !preceding) {
            delete message.questionRequest;
          } else {
            if (preceding && message.fileChanges) preceding.fileChanges = _mergeMobileFileChangeSummaries(preceding.fileChanges, message.fileChanges);
            thread.splice(index, 1);
          }
        } else {
          delete message.questionRequest;
        }
        changed = true;
        threadChanged = true;
      }
      if (threadChanged && String(__pmChat.activeSessionId || '').trim() === String(threadSid)) {
        _renderMobileChatSessionNow(threadSid);
      }
      if (threadChanged) _scheduleMobileThreadCacheSave(threadSid, 80);
    });
    // A runtime-only card has no compatibility row to trigger a repaint.
    const host = document.getElementById('pm-mobile-question-popover');
    if (sid === __pmChat.activeSessionId && host?.getAttribute('data-question-id') === qid) {
      _syncMobileQuestionComposerPopover(sid);
    }
    return changed;
  }
  if (_mobileQuestionIsResolved(qid)) {
    if (options.allowStatusRegression !== true) return false;
    delete __pmChat.resolvedQuestionIds[qid];
  }
  if (!Array.isArray(__pmChat.threads[sid])) __pmChat.threads[sid] = [];
  const thread = __pmChat.threads[sid];
  const matches = thread.filter((message) => String(message?.questionRequest?.id || '') === qid);
  let changed = false;
  if (matches.length) {
    matches.forEach((message) => {
      message.questionRequest = { ...(message.questionRequest || {}), ...question };
      changed = true;
    });
  } else if (options.create !== false) {
    // Attach to the live row of the run that asked (same request, after the
    // last real user row) so its tool stream and preamble stay with the
    // question. A separate question-only row is the fallback only.
    const host = _mobileQuestionHostRow(thread, question);
    if (host) {
      host.questionRequest = question;
    } else {
      thread.push({
        role: 'ai',
        timestamp: Date.now(),
        time: _nowTime(),
        body: { sender: 'Prometheus', text: '' },
        content: '',
        questionRequest: question,
      });
    }
    changed = true;
  }
  if (changed) _scheduleMobileThreadCacheSave(sid, 80);
  if (changed && String(__pmChat.activeSessionId || '').trim() === sid) _renderMobileChatSessionNow(sid);
  return changed;
}

// Preserve in-progress answers in pending question cards across the full
// innerHTML rebuild that _renderThread does every streaming tick. Without this,
// a re-render a few seconds after the user taps an option / types wipes their
// selections + typed text + focus, so they can only type one letter at a time
// and Submit ends up sending empty answers. Mirrors the desktop card behavior.
export function _captureMobileQuestionDraftState(root) {
  const out = {};
  if (!root) return out;
  try {
    root.querySelectorAll('[data-pm-q-card]').forEach((card) => {
      if (!card.classList || !card.classList.contains('pm-question-card')) return;
      const qid = card.getAttribute('data-pm-q-card');
      if (!qid) return;
      const previous = _mobileQuestionDrafts.get(qid) || {};
      const rawIndex = Number(card.getAttribute('data-pm-q-index'));
      const previousIndex = Number(previous.index);
      const state = {
        index: Number.isFinite(previousIndex) ? previousIndex : (Number.isFinite(rawIndex) ? Math.max(0, Math.floor(rawIndex)) : 0),
        selected: { ...(previous.selected || {}) },
        texts: { ...(previous.texts || {}) },
        others: { ...(previous.others || {}) },
        general: String(previous.general || ''),
        composeTarget: card.getAttribute('data-pm-q-compose-target') || previous.composeTarget || '',
        focus: null,
      };
      state.maxIndex = Math.max(Number(previous.maxIndex) || 0, Number(card.getAttribute('data-pm-q-max')) || 0, state.index);
      card.querySelectorAll('[data-pm-q]').forEach((block) => {
        const bid = block.getAttribute('data-pm-q') || '';
        state.selected[bid] = Array.from(block.querySelectorAll('.pm-q-opt.selected'))
          .map((el) => el.getAttribute('data-pm-q-opt') || '').filter(Boolean);
        const textEl = block.querySelector('[data-pm-q-text]');
        if (textEl) state.texts[bid] = textEl.value || '';
        const otherEl = block.querySelector('[data-pm-q-other]');
        if (otherEl) state.others[bid] = { value: otherEl.value || '' };
      });
      const gen = card.querySelector('[data-pm-q-general]');
      if (gen) state.general = gen.value || '';
      try {
        const active = document.activeElement;
        if (active && card.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
          let kind = '', key = '';
          if (active.hasAttribute('data-pm-q-general')) { kind = 'general'; }
          else {
            const block = active.closest('[data-pm-q]');
            key = block ? (block.getAttribute('data-pm-q') || '') : '';
            if (active.hasAttribute('data-pm-q-text')) kind = 'text';
            else if (active.hasAttribute('data-pm-q-other')) kind = 'other';
          }
          if (kind) {
            state.focus = {
              kind,
              key,
              selStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
              selEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
            };
          }
        }
      } catch {}
      out[qid] = state;
      _mobileQuestionDrafts.set(qid, state);
    });
  } catch {}
  return out;
}
export function _restoreMobileQuestionDraftState(root, map) {
  if (!root) return;
  try {
    const combined = { ...Object.fromEntries(_mobileQuestionDrafts), ...(map || {}) };
    Object.keys(combined).forEach((qid) => {
      const card = root.querySelector(`[data-pm-q-card="${_pmCssEscape(qid)}"]`);
      if (!card || !card.classList || !card.classList.contains('pm-question-card')) return;
      const state = combined[qid];
      if (Number.isFinite(Number(state.index))) card.setAttribute('data-pm-q-index', String(Math.max(0, Math.floor(Number(state.index)))));
      if (state.composeTarget) card.setAttribute('data-pm-q-compose-target', state.composeTarget);
      Object.entries(state.selected || {}).forEach(([bid, vals]) => {
        const block = card.querySelector(`[data-pm-q="${_pmCssEscape(bid)}"]`);
        if (!block || !Array.isArray(vals) || !vals.length) return;
        const want = new Set(vals);
        block.querySelectorAll('.pm-q-opt').forEach((el) => {
          const selected = want.has(el.getAttribute('data-pm-q-opt') || '');
          el.classList.toggle('selected', selected);
          el.setAttribute('aria-pressed', selected ? 'true' : 'false');
        });
      });
      Object.entries(state.texts || {}).forEach(([bid, val]) => {
        const block = card.querySelector(`[data-pm-q="${_pmCssEscape(bid)}"]`);
        const el = block?.querySelector('[data-pm-q-text]');
        if (el) el.value = val;
      });
      Object.entries(state.others || {}).forEach(([bid, info]) => {
        const block = card.querySelector(`[data-pm-q="${_pmCssEscape(bid)}"]`);
        const el = block?.querySelector('[data-pm-q-other]');
        if (el) el.value = info.value || '';
      });
      const gen = card.querySelector('[data-pm-q-general]');
      if (gen) gen.value = state.general || '';
      _syncMobileQuestionControls(card);
      try {
        if (state.focus && state.focus.kind) {
          let el = null;
          if (state.focus.kind === 'general') {
            el = gen;
          } else {
            const block = card.querySelector(`[data-pm-q="${_pmCssEscape(state.focus.key)}"]`);
            el = state.focus.kind === 'text'
              ? block?.querySelector('[data-pm-q-text]')
              : block?.querySelector('[data-pm-q-other]');
          }
          if (el && !el.hasAttribute('hidden') && document.activeElement !== el) {
            el.focus({ preventScroll: true });
            const len = el.value ? el.value.length : 0;
            const s = state.focus.selStart == null ? len : Math.min(state.focus.selStart, len);
            const e = state.focus.selEnd == null ? len : Math.min(state.focus.selEnd, len);
            if (typeof el.setSelectionRange === 'function') el.setSelectionRange(s, e);
          }
        }
      } catch {}
    });
  } catch {}
}

export function _mobileQuestionPayloadFromDraft(q, state) {
  if (!state) return null;
  return {
    answers: q.questions.map((qq) => ({
      id: qq.id,
      label: qq.label,
      mode: qq.mode,
      selected: qq.mode === 'text' ? [] : (Array.isArray(state.selected?.[qq.id]) ? state.selected[qq.id] : []),
      text: String(state.texts?.[qq.id] || '').trim(),
      other: String(state.others?.[qq.id]?.value || '').trim(),
    })),
    generalOther: String(state.general || '').trim(),
  };
}
export function _mobileQuestionStepIndex(q, state = _mobileQuestionDrafts.get(String(q?.id || '').trim())) {
  const total = Array.isArray(q?.questions) ? q.questions.length : 0;
  if (!total) return 0;
  const raw = Number(state?.index);
  return Number.isFinite(raw) ? Math.max(0, Math.min(total - 1, Math.floor(raw))) : 0;
}
// Furthest step the user has reached; the forward arrow stops there.
export function _mobileQuestionMaxIndex(q, state = null) {
  const saved = _mobileQuestionDrafts.get(String(q?.id || '').trim());
  return Math.max(Number(state?.maxIndex) || 0, Number(saved?.maxIndex) || 0, _mobileQuestionStepIndex(q, state || saved));
}
// ‹ › around the X/X counter: revisit a reached step without losing answers.
function _mobileQuestionNav(btn, delta) {
  const card = btn?.closest?.('[data-pm-q-card]');
  const qid = String(card?.getAttribute('data-pm-q-card') || '').trim();
  const host = card?.parentElement;
  if (!card || !qid || btn.disabled || host?.id !== 'pm-mobile-question-popover') return false;
  const captured = _captureMobileQuestionDraftState(host)[qid] || _mobileQuestionDrafts.get(qid) || {};
  const current = Number(card.getAttribute('data-pm-q-index')) || 0;
  const total = Number(card.getAttribute('data-pm-q-total')) || 1;
  const maxIndex = Math.max(Number(captured.maxIndex) || 0, current);
  const next = current + (Number(delta) < 0 ? -1 : 1);
  if (next < 0 || next >= total || next > maxIndex) return false;
  const state = { ...captured, index: next, maxIndex, focus: null };
  _mobileQuestionDrafts.set(qid, state);
  _syncMobileQuestionComposerPopover(__pmChat.activeSessionId, { [qid]: state });
  return true;
}
export function _rememberMobileQuestionPayload(q, payload, index) {
  const qid = String(q?.id || '').trim();
  if (!qid || !payload) return null;
  const previous = _mobileQuestionDrafts.get(qid) || {};
  const state = {
    ...previous,
    index: _mobileQuestionStepIndex(q, { index }),
    maxIndex: Math.max(Number(previous.maxIndex) || 0, _mobileQuestionStepIndex(q, { index })),
    selected: { ...(previous.selected || {}) },
    texts: { ...(previous.texts || {}) },
    others: { ...(previous.others || {}) },
    general: String(payload.generalOther || '').trim(),
    composeTarget: previous.composeTarget || '',
    focus: previous.focus || null,
  };
  (payload.answers || []).forEach((answer) => {
    const aid = String(answer?.id || '').trim();
    if (!aid) return;
    state.selected[aid] = Array.isArray(answer.selected) ? answer.selected.slice() : [];
    state.texts[aid] = String(answer.text || '');
    state.others[aid] = { ...(state.others[aid] || {}), value: String(answer.other || '') };
  });
  _mobileQuestionDrafts.set(qid, state);
  return state;
}
export function _collectMobileQuestionAnswers(q) {
  const card = document.querySelector(`[data-pm-q-card="${(window.CSS && CSS.escape) ? CSS.escape(q.id) : q.id}"]`);
  const saved = _mobileQuestionPayloadFromDraft(q, _mobileQuestionDrafts.get(q.id));
  const savedAnswers = new Map((saved?.answers || []).map((answer) => [String(answer.id || ''), answer]));
  const answers = q.questions.map((qq) => {
    const block = card?.querySelector(`[data-pm-q="${(window.CSS && CSS.escape) ? CSS.escape(qq.id) : qq.id}"]`);
    const previous = savedAnswers.get(String(qq.id));
    if (!block) return previous || { id: qq.id, label: qq.label, mode: qq.mode, selected: [], text: '', other: '' };
    const selected = block ? Array.from(block.querySelectorAll('.pm-q-opt.selected')).map((el) => el.getAttribute('data-pm-q-opt') || '').filter(Boolean) : [];
    const text = block ? String(block.querySelector('[data-pm-q-text]')?.value || '').trim() : '';
    const other = block ? String(block.querySelector('[data-pm-q-other]')?.value || '').trim() : '';
    return { id: qq.id, label: qq.label, mode: qq.mode, selected: qq.mode === 'single_select' ? selected.slice(0, 1) : selected, text, other };
  });
  const generalInput = card?.querySelector('[data-pm-q-general]');
  const generalOther = generalInput ? String(generalInput.value || '').trim() : String(saved?.generalOther || '').trim();
  return { answers, generalOther };
}

function _focusMobileQuestionComposer() {
  try { window.__pmMobileOpenChatComposer?.({ reason: 'question-focus' }); } catch {}
  const card = document.querySelector('[data-pm-q-card]');
  const answer = card?.querySelector('textarea:not([hidden]), input:not([hidden]), .pm-q-opt');
  if (answer) {
    try { answer.focus({ preventScroll: true }); } catch { try { answer.focus(); } catch {} }
    return;
  }
  const input = document.getElementById('pm-composer-input');
  if (!input) return;
  try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
}

export async function _submitMobileQuestionFromComposer(text, sessionId = __pmChat.activeSessionId) {
  const clean = String(text || '').trim();
  const sid = String(sessionId || '').trim();
  const staged = sid ? __pmChat.attachments?.[sid] : null;
  if (Array.isArray(staged) && staged.length) return false;
  const question = _getPendingQuestionForSession(sid);
  if (!question) return false;
  const submitted = await _submitMobileQuestion(question.id, { composerText: clean });
  return submitted === true;
}

// Most-recent pending question for a session. The rendered question lives in
// the composer popover so it stays directly above the input while the stream
// re-renders.
export function _getPendingQuestionForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  const runtime = mobileChatRuntimeAdapter.runtimeFor(sid);
  const runtimeQuestions = [...(runtime?.snapshot?.questions || [])];
  const runtimeQuestion = runtimeQuestions
    .reverse()
    .find((question) => String(question?.status || 'pending').toLowerCase() === 'pending');
  if (runtimeQuestion) return runtimeQuestion;
  // Before the first runtime hydration, a cached legacy thread may be the only
  // source available to the composer. Once the runtime has any question record
  // or a hydrated history, a legacy copy must never become a competing reader.
  if (runtimeQuestions.length || Number(runtime?.snapshot?.history?.revision || 0) > 0) return null;
  const thread = Array.isArray(__pmChat.threads?.[sid]) ? __pmChat.threads[sid] : [];
  for (let i = thread.length - 1; i >= 0; i--) {
    const q = thread[i]?.questionRequest;
    if (q && String(q.status || 'pending').toLowerCase() === 'pending') return q;
  }
  return null;
}

/** True while something waits for an answer where the message box normally is. */
export const _mobileAskPending = (sessionId) => !!_getPendingApprovalsForSession(sessionId).length || !!_getPendingQuestionForSession(sessionId);

// An approval goes first: the run is already stopped on it.
function _paintMobileApprovalComposerPopover(host, composer, approvals, sessionId) {
  const [approval] = approvals;
  const markup = _renderMobileApprovalCard(approval, { count: approvals.length > 1 ? `1 of ${approvals.length}` : '' });
  if (!paintAskHost(host, approval.id, markup) && !host.hidden) return;
  host.__pmQuestionMarkup = '';
  host.hidden = false;
  host.scrollTop = 0;
  host.removeAttribute('data-question-id');
  composer?.classList.add('has-pending-question');
  host.querySelectorAll('[data-pm-approval-action]').forEach(_wireMobileApprovalActionButton);
  document.getElementById('pm-composer-input')?.blur?.();
  try { window.__pmMobileQuestionComposerChanged?.(sessionId); } catch {}
}

function _paintMobileQuestionComposerPopover(host, composer, question, currentIndex, draftMap, sessionId) {
  const markup = _renderMobileQuestionCard({ ...question, currentIndex, maxIndex: _mobileQuestionMaxIndex(question, draftMap?.[String(question.id || '')]) });
  // Streaming/recovery refreshes must not replace an unchanged interactive
  // card: that restarts check transitions, loses the caret and blurs iOS inputs.
  if (!host.hidden && host.__pmQuestionMarkup === markup && host.firstElementChild) return;
  host.__pmQuestionMarkup = markup;
  host.__askMarkup = host.__askId = '';
  host.innerHTML = markup;
  host.hidden = false;
  host.setAttribute('data-question-id', String(question.id || ''));
  composer?.classList.add('has-pending-question');
  _restoreMobileQuestionDraftState(host, draftMap);
  try { window.__pmMobileQuestionComposerChanged?.(sessionId); } catch {}
}

export function _syncMobileQuestionComposerPopover(sessionId = __pmChat.activeSessionId, draftMap = {}) {
  const host = document.getElementById('pm-mobile-question-popover');
  if (!host) return;
  const transitionToken = Number(host.__pmQuestionTransitionToken || 0) + 1;
  host.__pmQuestionTransitionToken = transitionToken;
  const composer = document.getElementById('pm-composer');
  const liveDraftMap = host.hidden ? {} : _captureMobileQuestionDraftState(host);
  const approvals = _getPendingApprovalsForSession(sessionId);
  if (approvals.length) {
    host.classList.remove('pm-q-step-transitioning');
    _paintMobileApprovalComposerPopover(host, composer, approvals, sessionId);
    return;
  }
  const question = _getPendingQuestionForSession(sessionId);
  if (!question) {
    host.classList.remove('pm-q-step-transitioning');
    host.hidden = true;
    host.innerHTML = '';
    host.__pmQuestionMarkup = host.__askMarkup = host.__askId = '';
    host.removeAttribute('data-question-id');
    composer?.classList.remove('has-pending-question');
    try { window.__pmMobileQuestionComposerChanged?.(sessionId); } catch {}
    return;
  }
  document.getElementById('pm-composer-input')?.blur?.();
  const combinedDraftMap = { ...liveDraftMap, ...(draftMap || {}) };
  const currentIndex = _mobileQuestionStepIndex(question, combinedDraftMap[String(question.id || '')]);
  const previousCard = host.querySelector('[data-pm-q-card]');
  const previousIndex = Number(previousCard?.getAttribute('data-pm-q-index'));
  const stepChanged = !host.hidden && previousCard && Number.isFinite(previousIndex) && previousIndex !== currentIndex;
  if (!stepChanged) {
    host.classList.remove('pm-q-step-transitioning');
    _paintMobileQuestionComposerPopover(host, composer, question, currentIndex, combinedDraftMap, sessionId);
    return;
  }
  host.classList.add('pm-q-step-transitioning');
  previousCard.classList.add('pm-q-step-exit');
  window.setTimeout(() => {
    if (host.__pmQuestionTransitionToken !== transitionToken) return;
    _paintMobileQuestionComposerPopover(host, composer, question, currentIndex, combinedDraftMap, sessionId);
    const nextCard = host.querySelector('[data-pm-q-card]');
    nextCard?.classList.add('pm-q-step-enter');
    const reveal = () => nextCard?.classList.add('pm-q-step-enter-active');
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(reveal);
    else window.setTimeout(reveal, 16);
    window.setTimeout(() => {
      if (host.__pmQuestionTransitionToken !== transitionToken) return;
      nextCard?.classList.remove('pm-q-step-enter', 'pm-q-step-enter-active');
      host.classList.remove('pm-q-step-transitioning');
    }, 240);
  }, 110);
}

export function _mobileQuestionIsResolved(id) {
  return __pmChat.resolvedQuestionIds?.[String(id || '').trim()] === true;
}
async function _submitMobileQuestion(id, options = {}) {
  await _ensureMobileQuestionController();
  const qid = String(id || '').trim();
  const card = document.querySelector(`[data-pm-q-card="${_pmCssEscape(qid)}"]`);
  const submitButton = card?.querySelector('[data-pm-q-submit]');
  if (submitButton?.disabled) return false;
  const local = mobileQuestionController.findQuestion(qid, options.sessionId);
  if (local?.record) {
    const q = _normalizeMobileQuestion(local.record);
    const currentIndex = _mobileQuestionStepIndex(q);
    submitButton?.setAttribute('aria-busy', 'true');
    if (submitButton) submitButton.disabled = true;
    const result = await mobileQuestionController.submit(qid, {
      ...options,
      readAnswers: () => _collectMobileQuestionAnswers(q),
      readDraftAnswers: () => null,
      stepIndex: currentIndex,
      advanceStep: true,
      onStepAdvance: ({ payload, nextIndex, sessionId }) => {
        const state = _rememberMobileQuestionPayload(q, payload, nextIndex);
        _syncMobileQuestionComposerPopover(sessionId || q.sessionId || __pmChat.activeSessionId, { [qid]: state });
      },
    });
    if (!result.ok && submitButton) {
      submitButton.disabled = false;
      submitButton.removeAttribute('aria-busy');
      _syncMobileQuestionControls(card);
    }
    return result.ok === true;
  }

  const result = await mobileQuestionController.submit(qid, options);
  return result.ok === true;
}
async function _cancelMobileQuestion(id) {
  await _ensureMobileQuestionController();
  const result = await mobileQuestionController.cancel(id);
  return result.ok === true;
}
export function _upsertMobileQuestion(q) {
  if (!mobileQuestionController) return false;
  return mobileQuestionController.upsert(q).accepted;
}
function _updateMobileQuestionStatus(event, status) {
  if (!mobileQuestionController) return false;
  return mobileQuestionController.transition(event, status).some((result) => result.accepted);
}
if (typeof window !== 'undefined' && !window.__pmMobileQuestionBridgeInstalled) {
  window.__pmMobileQuestionBridgeInstalled = true;
  window._mobileQuestionToggleOption = _mobileQuestionToggleOption;
  window._mobileQuestionChoose = _mobileQuestionChoose;
  window._mobileQuestionOpenLogin = _mobileQuestionOpenLogin;
  window._mobileQuestionRememberDraft = _mobileQuestionRememberDraft;
  window._mobileQuestionNav = _mobileQuestionNav;
  window._submitMobileQuestion = _submitMobileQuestion;
  window._cancelMobileQuestion = _cancelMobileQuestion;
  wsEventBus.on('question_created', async (msg = {}) => {
    await _ensureMobileQuestionController();
    const q = _normalizeMobileQuestion(msg.question || {}, { ...msg, status: 'pending' });
    if (q.id && q.sessionId) _upsertMobileQuestion(q);
  });
  wsEventBus.on('question_answered', async (msg = {}) => {
    await _ensureMobileQuestionController();
    _updateMobileQuestionStatus(msg, 'answered');
  });
  wsEventBus.on('question_cancelled', async (msg = {}) => {
    await _ensureMobileQuestionController();
    _updateMobileQuestionStatus(msg, 'cancelled');
  });
  wsEventBus.on('question_expired', async (msg = {}) => {
    await _ensureMobileQuestionController();
    _updateMobileQuestionStatus(msg, 'expired');
  });
}
