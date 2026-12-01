// Desktop Prometheus question card: a separate card above the composer with a
// "Question" header, back/forward step arrows, numbered options, an inline
// "write your own" field and Skip/Submit actions.
//
// This module owns markup and DOM-local interaction rules only. ChatPage keeps
// lifecycle ownership (drafts, popover host, controller submit/cancel), so the
// inline handlers below call ChatPage's window-published functions:
// submitInlinePrometheusQuestion, cancelInlinePrometheusQuestion,
// skipInlinePrometheusQuestion, navigateInlinePrometheusQuestion,
// handleDesktopQuestionOptionChange and toggleQuestionRadio.
//
// Step rules: a single-question card never submits on click; the user selects
// and presses Submit. A multi-question card advances on a single-select click
// until the final question, which also waits for Submit. Back/forward arrows
// move between steps already reached without losing answers.

const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

export const DESKTOP_QUESTION_ICONS = Object.freeze({
  question: svg('<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.9.7c0 1.6-2.5 2.2-2.5 3.8"/><path d="M12 17.2h.01"/>'),
  prev: svg('<path d="m15 18-6-6 6-6"/>'),
  next: svg('<path d="m9 18 6-6-6-6"/>'),
  close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  arrow: svg('<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>'),
  check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  pencil: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
});

const MAX_WRITE_HEIGHT = 132;
// Native arrow keys move the checked radio. Treat a change that follows an
// arrow key as browsing, not as a click-to-advance answer.
const ARROW_BROWSE_MS = 600;

const fallbackEsc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const fallbackJs = (value) => fallbackEsc(JSON.stringify(String(value ?? '')));

function cssEscape(value) {
  const raw = String(value ?? '');
  if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') return globalThis.CSS.escape(raw);
  return raw.replace(/["\\\][]/g, '\\$&');
}

function clampIndex(value, total) {
  if (!total) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(total - 1, Math.floor(n))) : 0;
}

// Step facts for one render. maxIndex is the furthest step the user has
// reached; forward navigation never skips past it.
export function desktopQuestionStepState(question, { currentIndex = 0, maxIndex = 0 } = {}) {
  const items = Array.isArray(question?.questions) ? question.questions : [];
  const total = items.length;
  const index = clampIndex(currentIndex, total);
  const furthest = Math.max(index, clampIndex(maxIndex, total));
  const last = index >= total - 1;
  const item = items[index] || null;
  return {
    total,
    index,
    maxIndex: furthest,
    last,
    canBack: index > 0,
    canForward: index < furthest,
    autoAdvance: total > 1 && !last && item?.mode === 'single_select',
    submitLabel: total > 1 && !last ? 'Next' : 'Submit',
  };
}

function renderResolvedQuestion(question, esc) {
  const answerMap = new Map((question.answers || []).map((answer) => [String(answer?.id || ''), answer || {}]));
  const blocks = question.questions.map((q) => {
    const answer = answerMap.get(q.id) || {};
    const selected = Array.isArray(answer.selected) ? answer.selected : [];
    const other = String(answer.other || '').trim();
    const text = String(answer.text || '').trim();
    const answerText = [selected.join(', '), text, other ? `Other: ${other}` : ''].filter(Boolean).join('\n') || 'No answer';
    return `<div class="chat-approval-scope"><span>${esc(q.label)}</span>${esc(answerText).replace(/\n/g, '<br>')}</div>`;
  }).join('');
  return `<div class="chat-approval-card chat-approval-card-low chat-question-card chat-question-card-${esc(question.status)}" data-question-id="${esc(question.id)}">${blocks}</div>`;
}

// `question` must already be normalized (normalizeQuestionRecord). `esc` is the
// HTML escaper and `js` turns a value into an attribute-safe JS string literal.
export function renderDesktopQuestionCard(question, options = {}) {
  const esc = typeof options.esc === 'function' ? options.esc : fallbackEsc;
  const js = typeof options.js === 'function' ? options.js : fallbackJs;
  if (!question?.id || !Array.isArray(question.questions) || !question.questions.length) return '';
  if (question.status !== 'pending') return renderResolvedQuestion(question, esc);

  const step = desktopQuestionStepState(question, options);
  const q = question.questions[step.index];
  if (!q) return '';
  const icons = DESKTOP_QUESTION_ICONS;
  const idArg = js(question.id);
  const sessionArg = js(question.sessionId || '');
  const cardArgs = `{sessionId:${sessionArg},cardRoot:this.closest('.chat-question-card')}`;
  const qName = `${question.id}__${q.id}`;
  const labelId = `pq-label-${qName}`;
  const multi = q.mode === 'multi_select';
  const required = q.required !== false;

  const optionRows = (q.options || []).map((option, optIndex) => {
    const inputId = `${qName}__${optIndex}`;
    // mousedown on the row: a second click on the checked radio clears it, or
    // re-advances on a click-to-advance step.
    const reclick = multi ? '' : ` onmousedown="toggleQuestionRadio(${js(inputId)})"`;
    return `<label for="${esc(inputId)}" class="pq-option"${reclick}>`
      + `<input id="${esc(inputId)}" type="${multi ? 'checkbox' : 'radio'}" name="${esc(qName)}" value="${esc(option)}" data-question-id="${esc(q.id)}" onchange="handleDesktopQuestionOptionChange(${idArg}, ${js(q.id)}, ${js(q.mode)}, this)" />`
      + `<span class="pq-option-key" aria-hidden="true">${optIndex + 1}</span>`
      + `<span class="pq-option-label">${esc(option)}</span>`
      + `<span class="pq-option-end" aria-hidden="true">${multi ? icons.check : icons.arrow}</span>`
      + '</label>';
  }).join('');

  let writeField = '';
  if (q.mode === 'text') {
    writeField = `<textarea class="pq-input pq-write-input" data-question-text="${esc(q.id)}" rows="1" placeholder="Type your answer" aria-label="${esc(q.label)}"></textarea>`;
  } else if (q.allowOther) {
    writeField = `<textarea class="pq-input pq-write-input" data-question-other="${esc(q.id)}" rows="1" placeholder="Or write your own response" aria-label="Your own answer for ${esc(q.label)}"></textarea>`;
  }
  const write = writeField
    ? `<label class="pq-write">${icons.pencil}${writeField}</label>`
    : '<span class="pq-write pq-write-empty" aria-hidden="true"></span>';

  const nav = step.total > 1
    ? `<span class="pq-nav" role="group" aria-label="Question ${step.index + 1} of ${step.total}">`
      + `<button type="button" class="pq-icon-btn" data-question-nav="prev" aria-label="Previous question" title="Previous question" onclick="navigateInlinePrometheusQuestion(${idArg}, -1, this)"${step.canBack ? '' : ' disabled'}>${icons.prev}</button>`
      + `<span class="pq-progress"><span class="pq-progress-current">${step.index + 1}</span><span class="pq-progress-total"> of ${step.total}</span></span>`
      + `<button type="button" class="pq-icon-btn" data-question-nav="next" aria-label="Next question" title="Next question" onclick="navigateInlinePrometheusQuestion(${idArg}, 1, this)"${step.canForward ? '' : ' disabled'}>${icons.next}</button>`
      + '</span>'
    : '';

  const login = question.loginHandoff
    ? `<div class="pq-login-handoff"><span class="pq-login-origin">${esc(String(question.loginHandoff.url || ''))}</span><button class="pq-login-open" type="button" onclick="openDesktopLoginHandoff(${js(String(question.loginHandoff.url || ''))})">Open browser &amp; log in</button><span class="pq-login-note">You log in yourself. Prometheus never sees your password.</span></div>`
    : '';

  const skip = required
    ? ''
    : `<button type="button" class="pq-skip" onclick="skipInlinePrometheusQuestion(${idArg}, ${cardArgs})">Skip</button>`;
  const submit = `<button class="pq-submit" type="button" data-question-submit="1" onclick="submitInlinePrometheusQuestion(${idArg}, ${cardArgs})"${required ? ' disabled aria-disabled="true"' : ''}>${step.submitLabel}</button>`;

  return `<div class="chat-approval-card chat-approval-card-low chat-question-card chat-question-card-pending" data-question-id="${esc(question.id)}" data-question-current-index="${step.index}" data-question-max-index="${step.maxIndex}" data-question-total="${step.total}" data-question-auto-advance="${step.autoAdvance ? '1' : '0'}" role="group" aria-labelledby="${esc(labelId)}">`
    + `<div class="pq-head"><span class="pq-kicker">${icons.question}<span>Question</span></span><span class="pq-head-tools">${nav}<button type="button" class="pq-icon-btn pq-close" aria-label="Dismiss question" title="Dismiss question" onclick="cancelInlinePrometheusQuestion(${idArg}, {sessionId:${sessionArg}})">${icons.close}</button></span></div>`
    + `<div class="pq-block" data-question-compose-id="${esc(q.id)}" data-question-compose-mode="${esc(q.mode)}" data-question-compose-other="${q.allowOther ? 'true' : 'false'}" data-question-required="${required ? 'true' : 'false'}">`
    + `<div class="pq-q-label" id="${esc(labelId)}">${esc(q.label)}</div>`
    + (optionRows ? `<div class="pq-options" role="${multi ? 'group' : 'radiogroup'}" aria-labelledby="${esc(labelId)}">${optionRows}</div>` : '')
    + login
    + `<div class="pq-footer">${write}<span class="pq-actions">${skip}${submit}</span></div>`
    + '</div></div>';
}

export function autosizeDesktopQuestionField(field) {
  if (!field || field.tagName !== 'TEXTAREA' || !field.classList?.contains('pq-write-input')) return;
  field.style.height = 'auto';
  const height = Math.min(field.scrollHeight, MAX_WRITE_HEIGHT);
  field.style.height = `${height}px`;
  field.style.overflowY = field.scrollHeight > MAX_WRITE_HEIGHT ? 'auto' : 'hidden';
}

function visibleBlock(card) {
  return card?.querySelector?.('[data-question-compose-id]') || null;
}

export function desktopQuestionBlockAnswered(block) {
  if (!block) return false;
  if (block.querySelector('input[type="radio"]:checked, input[type="checkbox"]:checked')) return true;
  return Array.from(block.querySelectorAll('textarea')).some((field) => String(field.value || '').trim());
}

// Submit stays disabled until the visible required question has an answer.
export function syncDesktopQuestionCardControls(card) {
  if (!card?.classList?.contains('chat-question-card-pending')) return;
  const block = visibleBlock(card);
  const submit = card.querySelector('[data-question-submit]');
  if (!block || !submit) return;
  block.querySelectorAll('.pq-write-input').forEach(autosizeDesktopQuestionField);
  const ready = block.getAttribute('data-question-required') === 'false' || desktopQuestionBlockAnswered(block);
  submit.disabled = !ready;
  submit.setAttribute('aria-disabled', ready ? 'false' : 'true');
  card.classList.toggle('pq-ready', ready);
}

// Called from the option onchange. Keeps single-select answers exclusive with
// the typed response, refreshes the Submit state and reports whether this
// change should advance a multi-question card.
export function prepareDesktopQuestionOptionChange(card, itemId, mode) {
  if (!card) return false;
  const block = card.querySelector(`[data-question-compose-id="${cssEscape(itemId)}"]`) || visibleBlock(card);
  const single = String(mode || '').trim().toLowerCase() === 'single_select';
  const checked = block?.querySelector(`input[data-question-id="${cssEscape(itemId)}"]:checked`) || null;
  if (single && checked) {
    const other = block.querySelector('[data-question-other]');
    if (other && other.value) {
      other.value = '';
      autosizeDesktopQuestionField(other);
    }
  }
  syncDesktopQuestionCardControls(card);
  const browsing = Date.now() - Number(card.__pqArrowAt || 0) < ARROW_BROWSE_MS;
  return single && !!checked && !browsing && card.getAttribute('data-question-auto-advance') === '1';
}

export function desktopQuestionNavTarget(card, delta) {
  if (!card) return -1;
  const total = Number(card.getAttribute('data-question-total')) || 0;
  const current = Number(card.getAttribute('data-question-current-index')) || 0;
  const furthest = Math.max(current, Number(card.getAttribute('data-question-max-index')) || 0);
  const next = current + (Number(delta) < 0 ? -1 : 1);
  if (next < 0 || next >= total || next > furthest) return -1;
  return next;
}

export function clearDesktopQuestionBlock(card) {
  const block = visibleBlock(card);
  if (!block) return;
  block.querySelectorAll('input[type="radio"], input[type="checkbox"]').forEach((input) => { input.checked = false; });
  block.querySelectorAll('textarea').forEach((field) => { field.value = ''; autosizeDesktopQuestionField(field); });
  syncDesktopQuestionCardControls(card);
}

// Delegated, install-once listeners: autosize + exclusivity for the typed
// response, compose-target tracking, Enter to submit, 1-9 to pick an option.
export function installDesktopQuestionCardInteractions(root = globalThis.document) {
  if (!root || root.__pqInteractionsInstalled) return;
  root.__pqInteractionsInstalled = true;
  const pendingCard = (node) => node?.closest?.('.chat-question-card.chat-question-card-pending') || null;

  root.addEventListener('input', (event) => {
    const field = event.target?.closest?.('.pq-write-input');
    const card = pendingCard(field);
    if (!field || !card) return;
    const block = field.closest('[data-question-compose-id]');
    if (field.hasAttribute('data-question-other') && String(field.value || '').trim()
      && block?.getAttribute('data-question-compose-mode') === 'single_select') {
      block.querySelectorAll('input[type="radio"]:checked').forEach((input) => { input.checked = false; });
    }
    syncDesktopQuestionCardControls(card);
  });

  root.addEventListener('focusin', (event) => {
    const field = event.target?.closest?.('.pq-write-input');
    const card = pendingCard(field);
    if (!field || !card) return;
    const otherId = field.getAttribute('data-question-other');
    const textId = field.getAttribute('data-question-text');
    card.setAttribute('data-question-compose-target', otherId ? `${otherId}::other` : `${textId}::text`);
  });

  root.addEventListener('keydown', (event) => {
    const target = event.target;
    const card = pendingCard(target);
    if (!card || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const inText = target.tagName === 'TEXTAREA';
    if (event.key === 'Enter' && !event.shiftKey) {
      const submit = card.querySelector('[data-question-submit]');
      if (!submit) return;
      event.preventDefault();
      if (!submit.disabled) submit.click();
      return;
    }
    if (inText) return;
    if (/^Arrow/.test(event.key) && target.type === 'radio') {
      card.__pqArrowAt = Date.now();
      return;
    }
    if (/^[1-9]$/.test(event.key)) {
      const input = card.querySelectorAll('.pq-option input')[Number(event.key) - 1];
      if (!input) return;
      event.preventDefault();
      try { input.focus({ preventScroll: true }); } catch {}
      if (input.type === 'radio' && input.checked) input.dispatchEvent(new Event('change', { bubbles: true }));
      else input.click();
    }
  });
}
