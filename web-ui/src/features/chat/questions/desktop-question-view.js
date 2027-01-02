// Desktop question card: the ask card with numbered options, step arrows, a field for
// your own answer and one Submit button.
//
// This module owns markup and DOM-local interaction rules only. ChatPage keeps
// lifecycle ownership (drafts, popover host, controller submit/cancel), so the
// inline handlers below call ChatPage's window-published functions:
// submitInlinePrometheusQuestion, cancelInlinePrometheusQuestion,
// answerInlinePrometheusQuestion, navigateInlinePrometheusQuestion, openDesktopLoginHandoff,
// handleDesktopQuestionOptionChange and toggleQuestionRadio.
//
// Step rules: a single-question card never submits on click; the user selects
// and presses Submit. A multi-question card advances on a single-select click
// until the final question, which also waits for Submit. Back/forward arrows
// move between steps already reached without losing answers.

import { askEsc } from '../../approvals/ask-card.js';
import { questionChoice, questionHead, questionKey, questionWrite, renderQuestionChoice } from './question-ask.js';
import { syncQuestionSubmit } from './question-submit.js';

const MAX_WRITE_HEIGHT = 132;
// Native arrow keys move the checked radio. Treat a change that follows an
// arrow key as browsing, not as a click-to-advance answer.
const ARROW_BROWSE_MS = 600;

const fallbackJs = (value) => askEsc(JSON.stringify(String(value ?? '')));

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

// `question` must already be normalized (normalizeQuestionRecord). `js` turns a
// value into an attribute-safe JS string literal.
export function renderDesktopQuestionCard(question, options = {}) {
  const js = typeof options.js === 'function' ? options.js : fallbackJs;
  // Nothing is left behind once it is answered: the answer went to the agent, and its reply follows.
  if (!question?.id || !Array.isArray(question.questions) || question.status !== 'pending') return '';

  const step = desktopQuestionStepState(question, options);
  const q = question.questions[step.index];
  if (!q) return '';
  const idArg = js(question.id);
  const sessionArg = js(question.sessionId || '');
  const qName = `${question.id}__${q.id}`;
  const labelId = `pq-label-${qName}`;
  const multi = q.mode === 'multi_select';
  const required = q.required !== false;
  const className = 'chat-question-card chat-question-card-pending';
  const attrs = `data-question-id="${askEsc(question.id)}" data-question-current-index="${step.index}" data-question-max-index="${step.maxIndex}" data-question-total="${step.total}" data-question-auto-advance="${step.autoAdvance ? '1' : '0'}"`;
  const blockAttrs = `data-question-compose-id="${askEsc(q.id)}" data-question-compose-mode="${askEsc(q.mode)}" data-question-required="${required ? 'true' : 'false'}"`;

  const choice = questionChoice(question, q);
  if (choice) {
    return renderQuestionChoice(question, choice, {
      attrs, className,
      act: (button) => (button.open
        ? `onclick="openDesktopLoginHandoff(${idArg}, this)"`
        : `onclick="answerInlinePrometheusQuestion(${idArg}, ${q.options.indexOf(button.option)}, this, ${sessionArg})"`),
      fields: `<div ${blockAttrs}>${q.options.map((option) => `<input type="radio" tabindex="-1" name="${askEsc(qName)}" value="${askEsc(option)}" data-question-id="${askEsc(q.id)}">`).join('')}</div>`,
    });
  }

  const optionRows = (q.options || []).map((option, optIndex) => {
    const inputId = `${qName}__${optIndex}`;
    // mousedown on the row: a second click on the checked radio clears it, or
    // re-advances on a click-to-advance step.
    const reclick = multi ? '' : ` onmousedown="toggleQuestionRadio(${js(inputId)})"`;
    return `<label for="${askEsc(inputId)}" class="ask-opt"${reclick}>`
      + `<input id="${askEsc(inputId)}" type="${multi ? 'checkbox' : 'radio'}" name="${askEsc(qName)}" value="${askEsc(option)}" data-question-id="${askEsc(q.id)}" onchange="handleDesktopQuestionOptionChange(${idArg}, ${js(q.id)}, ${js(q.mode)}, this)" />`
      + `${questionKey(optIndex)}<span>${askEsc(option)}</span></label>`;
  }).join('');

  const field = (attr, placeholder, label) => `<textarea class="pq-write-input" ${attr}="${askEsc(q.id)}" rows="1" placeholder="${placeholder}" aria-label="${askEsc(label)}"></textarea>`;
  const write = q.mode === 'text' ? field('data-question-text', 'Type your answer', q.label)
    : q.allowOther ? field('data-question-other', 'Something else', `Your own answer for ${q.label}`) : '';
  const nav = (name, delta, on) => `data-question-nav="${name}" onclick="navigateInlinePrometheusQuestion(${idArg}, ${delta}, this)"${on ? '' : ' disabled'}`;

  return `<div class="ask-card ${className}" ${attrs} role="group" aria-labelledby="${askEsc(labelId)}">`
    + questionHead({ label: q.label, labelId, index: step.index, total: step.total, stepClass: 'pq-progress',
      prev: nav('prev', -1, step.canBack), next: nav('next', 1, step.canForward),
      close: `data-question-close onclick="cancelInlinePrometheusQuestion(${idArg}, {sessionId:${sessionArg}})"` })
    + `<div class="ask-block" ${blockAttrs}>`
    + (optionRows ? `<div class="ask-opts" role="${multi ? 'group' : 'radiogroup'}" aria-labelledby="${askEsc(labelId)}">${optionRows}</div>` : '')
    + `<div class="ask-foot">${questionWrite(write)}<button class="ask-btn ask-yes${required ? ' is-waiting' : ''}" type="button" data-question-submit="${step.submitLabel}" onclick="submitInlinePrometheusQuestion(${idArg}, {sessionId:${sessionArg},cardRoot:this.closest('.chat-question-card')})"${required ? ' disabled' : ''}>${required ? step.submitLabel : 'Skip'}</button></div>`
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
  const answered = desktopQuestionBlockAnswered(block);
  const required = block.getAttribute('data-question-required') !== 'false';
  submit.disabled = required && !answered;
  syncQuestionSubmit(submit, { answered, required, label: submit.dataset.questionSubmit });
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
      const input = card.querySelectorAll('.ask-opt input')[Number(event.key) - 1];
      if (!input) return;
      event.preventDefault();
      try { input.focus({ preventScroll: true }); } catch {}
      if (input.type === 'radio' && input.checked) input.dispatchEvent(new Event('change', { bubbles: true }));
      else input.click();
    }
  });
}
