import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readPageSource(path.join(root, relative));
const chatPage = read('web-ui/src/pages/ChatPage.js');
const view = read('web-ui/src/features/chat/questions/desktop-question-view.js');
const styles = read('web-ui/src/styles/desktop-question-card.css');
const html = read('web-ui/index.html');

// Markup is owned by the view module; ChatPage resolves the step from drafts.
assert.match(view, /export function renderDesktopQuestionCard\(/,
  'desktop question card markup must live in the question view module');
assert.match(chatPage, /return renderDesktopQuestionCard\(question, \{ currentIndex, maxIndex, esc: escHtml, js: encodeInlineJsString \}\)/,
  'ChatPage must render through the view module with the furthest step reached');
assert.match(view, /const q = question\.questions\[step\.index\]/,
  'pending desktop cards must render only the active question');
assert.match(view, /data-question-current-index=/,
  'desktop cards must expose their active step for draft preservation');
assert.match(view, /data-question-max-index=/,
  'desktop cards must expose the furthest step reached for forward navigation');
assert.match(view, /data-question-submit=/,
  'desktop question cards must expose a semantic submit/next control');
assert.match(view, /handleDesktopQuestionOptionChange\(/,
  'options must route through the desktop option handler');
assert.match(view, /autoAdvance: total > 1 && !last && item\?\.mode === 'single_select'/,
  'only non-final single-select steps of multi-question cards may advance on click');
assert.match(view, /submitLabel: total > 1 && !last \? 'Next' : 'Submit'/,
  'single-question cards and final steps must wait for an explicit Submit');
assert.match(view, /data-question-nav="prev"[\s\S]*?pq-progress[\s\S]*?data-question-nav="next"/,
  'back/forward arrows must sit before and after the step counter');
assert.match(view, /Type your answer/, 'text questions must own an inline answer field');
assert.match(view, /Or write your own response/, 'Other answers must own an inline answer field');
assert.match(chatPage, /const desktopQuestionDrafts = new Map\(\)/,
  'desktop question steps must have a DOM-independent draft store');
assert.match(chatPage, /advanceStep: options\.advanceStep !== false/,
  'desktop submit must advance intermediate question steps locally');
assert.match(chatPage, /syncDesktopQuestionCardAfterStep\(/,
  'desktop step advance must repaint the single composer-owned card');
assert.match(chatPage, /desktopQuestionDrafts\.set\(qid, state\)/,
  'desktop question drafts must be saved before stream-driven repaints');
assert.match(chatPage, /function navigateInlinePrometheusQuestion\(/,
  'desktop cards must support back/forward step navigation');
assert.match(chatPage, /if \(host\.__pqMarkup !== markup \|\| !host\.firstElementChild\)/,
  'stream repaints must keep an unchanged question card DOM');
assert.match(chatPage, /\|\| \(!!questionStatus && !isPendingQuestionMsg\);/,
  'answered/cancelled/expired question rows must not render a receipt below the reply');

// The host is its own card above the composer, not a composer shelf row.
const shelfStart = html.indexOf('<div id="desktop-composer-shelf">');
const hostAt = html.indexOf('<div id="chat-question-popover"');
const attachAt = html.indexOf('<div id="chat-composer-attachment-stack"');
assert(shelfStart >= 0 && hostAt > shelfStart && attachAt > hostAt, 'question host must stay inside the composer element for anchoring');
assert(!html.slice(shelfStart, html.indexOf('<!-- Pending question', shelfStart)).includes('chat-question-popover'),
  'question host must not be a row of the composer shelf');
assert.match(html, /<link rel="stylesheet" href="src\/styles\/desktop-question-card\.css">/,
  'desktop shell must load the question card stylesheet');
assert.match(styles, /#chat-view > \.chat-input-area > #chat-question-popover \{[\s\S]*?position: absolute;[\s\S]*?bottom: calc\(100% \+ 10px\);/,
  'question card must float above the composer');
assert.match(styles, /\.chat-question-card \.pq-submit:disabled/,
  'Submit must render a disabled state until the question is answered');

console.log('Desktop question composer contract passed.');
