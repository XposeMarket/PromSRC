// Question markup shared by desktop and mobile: the parts of a question card, and the two kinds of
// question that are really one yes or no (log in for Prom, a website asking for something).
import { ASK_ICONS, askEsc, renderAskCard } from '../../approvals/ask-card.js';
import { loginOpened } from './question-submit.js';

const LOGGED_IN = "I'm logged in";

const PERMISSION_TITLES = { 'know your location': 'Share your location?' };

/** { title, note, rows, no, yes, more } with { label, option } or { label, open: true } buttons, or null. */
export function questionChoice(question, item) {
  const options = item?.options || [];
  const login = question?.loginHandoff;
  if (login && options.includes(LOGGED_IN)) {
    const opened = loginOpened(question.id);
    const done = { label: LOGGED_IN, option: LOGGED_IN };
    return {
      title: `Log in to ${login.site || 'this site'}`,
      note: login.reason || 'You type it yourself. Prom never sees your password.',
      rows: [['Site', login.url], ['Password', 'You type it yourself. Prom never sees it.']].filter(([, value]) => value),
      no: options.includes('Skip') ? { label: 'Skip', option: 'Skip' } : null,
      yes: opened ? done : { label: 'Open browser', open: true },
      more: [opened ? { label: 'Open browser again', open: true } : done],
    };
  }
  // Written by gateway/browser/inapp-site-permissions.ts.
  const site = String(item?.id || '').startsWith('site_permission_')
    && /^Site permission: (.+?) wants to (.+?)(?: \(([^()]*)\))?\. Allow it\?$/.exec(item.label);
  const once = options.find((option) => /^Allow this time$/.test(option));
  if (!site || !once) return null;
  const [, host, what, where] = site;
  return {
    title: PERMISSION_TITLES[what] || `Let this site ${what}?`,
    note: host,
    rows: where ? [['Where', where.replace(/^(?:the|a) /, (word) => word[0].toUpperCase() + word.slice(1))]] : [],
    no: options.includes('Block') ? { label: 'Block', option: 'Block' } : null,
    yes: { label: 'Allow once', option: once },
    more: options.filter((option) => option.startsWith('Always allow')).map((option) => ({ label: option, option })),
  };
}

/** `act(button)` returns trusted attributes; `fields` keeps the real options in the card for the answer reader. */
export function renderQuestionChoice(question, choice, { act, attrs, className, fields }) {
  const button = (value) => value && { label: value.label, attrs: act(value) };
  return renderAskCard({
    id: question.id, title: choice.title, note: choice.note, rows: choice.rows, attrs, className,
    body: `<div hidden>${fields}</div>`,
    deny: button(choice.no), allow: button(choice.yes), actions: choice.more.map(button),
  });
}

export const questionKey = (index) => `<span class="ask-key" aria-hidden="true"><b>${index + 1}</b>${ASK_ICONS.check}</span>`;

/** Title row: the question, the steps when there are several, and close. Attributes are trusted. */
export function questionHead({ label, labelId, index = 0, total = 1, prev = '', next = '', close = '', stepClass = '' }) {
  const icon = (name, text, attrs) => `<button type="button" class="ask-icon" aria-label="${text}" title="${text}" ${attrs}>${ASK_ICONS[name]}</button>`;
  return `<header class="ask-head"><div class="ask-title" id="${askEsc(labelId)}">${askEsc(label)}</div>`
    + (total > 1 ? `<span class="ask-steps" role="group" aria-label="Question ${index + 1} of ${total}">${icon('prev', 'Previous question', prev)}<span class="ask-count ${stepClass}">${index + 1} of ${total}</span>${icon('next', 'Next question', next)}</span>` : '')
    + `${icon('close', 'Close', close)}</header>`;
}

export const questionWrite = (textarea) => (textarea ? `<label class="ask-write">${ASK_ICONS.pencil}${textarea}</label>` : '');
