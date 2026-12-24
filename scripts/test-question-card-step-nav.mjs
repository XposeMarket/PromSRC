// Question card step rules and navigation, exercised in a real browser.
// Desktop: single-question cards select then Submit; multi-question cards
// advance on single-select clicks until the final step, which waits for
// Submit; ‹ › arrows revisit reached steps; the card floats above the
// composer as its own surface. Mobile: ‹ › around the X/X counter revisit
// reached steps and keep earlier answers.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { parse } = require('acorn');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readPageSource(path.join(root, p));

function fn(source, name) {
  let found;
  function walk(node) {
    if (!node || typeof node !== 'object' || found) return;
    if (node.type === 'FunctionDeclaration' && node.id?.name === name) { found = source.slice(node.start, node.end); return; }
    for (const v of Object.values(node)) if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') walk(v);
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  assert.ok(found, `missing function ${name}`);
  return found;
}

const viewSource = read('web-ui/src/features/chat/questions/desktop-question-view.js').replace(/^export /gm, '');
const desktopCss = [
  'web-ui/src/styles/components.css',
  'web-ui/src/styles/desktop-composer-shelf.css',
  'web-ui/src/styles/desktop-question-card.css',
].map(read).join('\n').replace(/url\([^)]*\)/g, 'none');
const renderer = read('web-ui/src/mobile/mobile-chat-renderer-runtime.js');
const pages = read('web-ui/src/mobile/mobile-pages.js');
const mobileSources = [
  fn(renderer, '_renderMobileQuestionCard'),
  ...['_captureMobileQuestionDraftState', '_restoreMobileQuestionDraftState', '_mobileQuestionStepIndex', '_mobileQuestionMaxIndex', '_mobileQuestionNav', '_mobileQuestionToggleOption'].map((n) => fn(pages, n)),
];

const single = { id: 'single', sessionId: 's1', status: 'pending', questions: [
  { id: 'skill', label: 'Which skill would you pick?', mode: 'single_select', options: ['Instrument', 'Language', 'Cooking'], allowOther: true, required: true },
] };
const multi = { id: 'multi', sessionId: 's1', status: 'pending', questions: [
  { id: 'lang', label: 'Which language?', mode: 'single_select', options: ['Spanish', 'Japanese', 'French'], allowOther: true, required: true },
  { id: 'why', label: 'Why learn it?', mode: 'multi_select', options: ['Travel', 'Work', 'Family'], allowOther: true, required: true },
  { id: 'notes', label: 'Anything else?', mode: 'text', options: [], allowOther: true, required: true },
] };
const optional = { id: 'opt', sessionId: 's1', status: 'pending', questions: [
  { id: 'extra', label: 'Optional detail?', mode: 'single_select', options: ['A', 'B'], allowOther: true, required: false },
] };

const browser = await chromium.launch({ headless: true });
try {
  // ── Desktop ────────────────────────────────────────────────────────────
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await page.setContent(`<html data-theme="dark"><body>
    <div id="chat-view" style="position:relative;width:1000px;height:760px;--text:#ececec;--muted:#9a9a9a;--composer-bg:rgba(40,40,44,.9);--composer-border:rgba(255,255,255,.13);--pm-chat-page-bg:#1b1b1f">
      <div id="chat-messages"></div>
      <div class="chat-input-area">
        <div id="desktop-composer-shelf"></div>
        <div id="chat-question-popover" class="chat-question-popover" style="display:block"></div>
        <div class="chat-input-row"><textarea id="chat-input" rows="1"></textarea></div>
      </div>
    </div></body></html>`);
  await page.addStyleTag({ content: desktopCss });
  await page.evaluate(({ viewSource, data }) => {
    window.eval(`${viewSource}
      window.view = { renderDesktopQuestionCard, prepareDesktopQuestionOptionChange, desktopQuestionNavTarget, syncDesktopQuestionCardControls, installDesktopQuestionCardInteractions };`);
    window.data = data;
    window.calls = [];
    window.lastAdvance = null;
    window.handleDesktopQuestionOptionChange = (qid, itemId, mode, input) => {
      window.lastAdvance = view.prepareDesktopQuestionOptionChange(input.closest('.chat-question-card'), itemId, mode);
      calls.push(['change', itemId, window.lastAdvance]);
    };
    window.submitInlinePrometheusQuestion = (id) => calls.push(['submit', id]);
    window.cancelInlinePrometheusQuestion = (id) => calls.push(['cancel', id]);
    window.skipInlinePrometheusQuestion = (id) => calls.push(['skip', id]);
    window.navigateInlinePrometheusQuestion = (id, delta) => calls.push(['nav', id, delta]);
    window.toggleQuestionRadio = () => {};
    window.show = (key, opts = {}) => {
      const host = document.getElementById('chat-question-popover');
      host.innerHTML = view.renderDesktopQuestionCard(data[key], opts);
      view.syncDesktopQuestionCardControls(host.firstElementChild);
      calls.length = 0;
      window.lastAdvance = null;
      return host.firstElementChild;
    };
    view.installDesktopQuestionCardInteractions(document);
  }, { viewSource, data: { single, multi, optional } });

  // Single question: select, then Submit. Never auto-submits.
  await page.evaluate(() => show('single', { currentIndex: 0, maxIndex: 0 }));
  const card = page.locator('#chat-question-popover .chat-question-card');
  assert.equal(await card.locator('.pq-nav').count(), 0, 'single question has no step arrows');
  assert.equal(await card.locator('.pq-kicker').innerText(), 'Question');
  assert.equal(await card.locator('.pq-submit').innerText(), 'Submit');
  assert.equal(await card.getAttribute('data-question-auto-advance'), '0');
  assert.equal(await card.locator('.pq-submit').isDisabled(), true, 'Submit starts disabled');
  assert.deepEqual(await card.locator('.pq-option-key').allInnerTexts(), ['1', '2', '3']);
  await card.locator('.pq-option').nth(1).click();
  assert.equal(await card.locator('.pq-option input').nth(1).isChecked(), true);
  assert.equal(await page.evaluate(() => window.lastAdvance), false, 'single question never advances on click');
  assert.equal(await page.evaluate(() => calls.some(([kind]) => kind === 'submit')), false, 'click does not submit');
  assert.equal(await card.locator('.pq-submit').isDisabled(), false, 'Submit enables after a selection');

  // Card floats above the composer as its own surface, same width.
  const geometry = await page.evaluate(() => {
    const host = document.getElementById('chat-question-popover').getBoundingClientRect();
    const composer = document.querySelector('.chat-input-area').getBoundingClientRect();
    const style = getComputedStyle(document.getElementById('chat-question-popover'));
    return { hostBottom: host.bottom, composerTop: composer.top, hostLeft: host.left, composerLeft: composer.left, hostWidth: host.width, composerWidth: composer.width, position: style.position, radius: style.borderTopLeftRadius };
  });
  assert.equal(geometry.position, 'absolute');
  assert.ok(geometry.composerTop - geometry.hostBottom >= 8 && geometry.composerTop - geometry.hostBottom <= 12, `card sits above the composer with a gap: ${JSON.stringify(geometry)}`);
  assert.ok(Math.abs(geometry.hostLeft - geometry.composerLeft) < 1 && Math.abs(geometry.hostWidth - geometry.composerWidth) < 1, `card matches composer width: ${JSON.stringify(geometry)}`);
  assert.notEqual(geometry.radius, '0px');

  // Typing your own response replaces the single-select choice; Enter submits.
  const write = card.locator('[data-question-other="skill"]');
  assert.equal(await write.getAttribute('placeholder'), 'Or write your own response');
  await write.fill('Woodworking');
  assert.equal(await card.locator('.pq-option input:checked').count(), 0, 'typed answer clears the selected option');
  assert.equal(await card.locator('.pq-submit').isDisabled(), false);
  await write.press('Enter');
  assert.deepEqual(await page.evaluate(() => calls.filter(([kind]) => kind === 'submit')), [['submit', 'single']], 'Enter in the answer field submits');
  await write.fill('');
  assert.equal(await card.locator('.pq-submit').isDisabled(), true, 'clearing the only answer disables Submit');
  await card.locator('.pq-option').first().click();
  await card.locator('.pq-option input').first().focus();
  await page.keyboard.press('3');
  assert.equal(await card.locator('.pq-option input').nth(2).isChecked(), true, 'number keys pick options');

  // Multi question, step 1 of 3: click advances; arrows bounded by reached steps.
  await page.evaluate(() => show('multi', { currentIndex: 0, maxIndex: 0 }));
  assert.equal(await card.locator('.pq-progress').innerText(), '1 of 3');
  assert.equal(await card.locator('.pq-submit').innerText(), 'Next');
  assert.equal(await card.getAttribute('data-question-auto-advance'), '1');
  assert.equal(await card.locator('[data-question-nav="prev"]').isDisabled(), true);
  assert.equal(await card.locator('[data-question-nav="next"]').isDisabled(), true, 'cannot skip ahead to an unreached step');
  await card.locator('.pq-option').nth(2).click();
  assert.equal(await page.evaluate(() => window.lastAdvance), true, 'non-final single-select click advances');
  // Arrow keys browse the radio group without advancing.
  await page.evaluate(() => show('multi', { currentIndex: 0, maxIndex: 0 }));
  await card.locator('.pq-option').first().click();
  await card.locator('.pq-option input').first().focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await card.locator('.pq-option input').nth(1).isChecked(), true);
  assert.equal(await page.evaluate(() => window.lastAdvance), false, 'arrow-key browsing does not advance');

  await page.evaluate(() => show('multi', { currentIndex: 0, maxIndex: 2 }));
  assert.equal(await card.locator('[data-question-nav="next"]').isDisabled(), false, 'forward arrow returns to a reached step');
  assert.deepEqual(await page.evaluate(() => {
    const el = document.querySelector('#chat-question-popover .chat-question-card');
    return [view.desktopQuestionNavTarget(el, 1), view.desktopQuestionNavTarget(el, -1)];
  }), [1, -1]);
  await card.locator('[data-question-nav="next"]').click();
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ['nav', 'multi', 1]);

  // Multi-select middle step: no click-advance, check marks instead of arrows.
  await page.evaluate(() => show('multi', { currentIndex: 1, maxIndex: 2 }));
  assert.equal(await card.getAttribute('data-question-auto-advance'), '0');
  assert.equal(await card.locator('.pq-option input[type="checkbox"]').count(), 3);
  await card.locator('.pq-option').first().click();
  assert.equal(await page.evaluate(() => window.lastAdvance), false);

  // Final step: Submit, both arrows reflect position.
  await page.evaluate(() => show('multi', { currentIndex: 2, maxIndex: 2 }));
  assert.equal(await card.locator('.pq-progress').innerText(), '3 of 3');
  assert.equal(await card.locator('.pq-submit').innerText(), 'Submit');
  assert.equal(await card.getAttribute('data-question-auto-advance'), '0');
  assert.equal(await card.locator('[data-question-nav="prev"]').isDisabled(), false);
  assert.equal(await card.locator('[data-question-nav="next"]').isDisabled(), true);
  assert.equal(await card.locator('[data-question-text="notes"]').getAttribute('placeholder'), 'Type your answer');

  // Optional question: Skip offered, Submit ready immediately.
  await page.evaluate(() => show('optional', { currentIndex: 0 }));
  assert.equal(await card.locator('.pq-skip').count(), 1);
  assert.equal(await card.locator('.pq-submit').isDisabled(), false);
  await card.locator('.pq-close').click();
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ['cancel', 'opt']);

  // ── Mobile ─────────────────────────────────────────────────────────────
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await phone.setContent('<html><body class="pm-mobile-active"><form id="pm-composer" class="pm-composer has-pending-question"><div id="pm-mobile-question-popover" class="pm-mobile-question-popover"></div></form></body></html>');
  await phone.addStyleTag({ content: `${read('web-ui/src/styles/mobile.css')}\n${read('web-ui/src/styles/mobile-composer-stack.css')}`.replace(/url\([^)]*\)/g, 'none') });
  await phone.evaluate(({ sources, question }) => {
    window.eval(`const _mobileQuestionDrafts = new Map();
      const _normalizeMobileQuestion = q => q;
      const _pmCssEscape = s => CSS.escape(s);
      const _clearMobileQuestionValidationToast = () => {};
      const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const __pmChat = { activeSessionId: 's1' };
      const _mobileQuestionRememberDraft = (el) => { const c = el.closest('[data-pm-q-card]'); _captureMobileQuestionDraftState(c.parentElement); };
      const host = document.getElementById('pm-mobile-question-popover');
      const question = ${JSON.stringify(question)};
      function _syncMobileQuestionComposerPopover(sid, map) {
        const state = map[question.id];
        host.innerHTML = _renderMobileQuestionCard({ ...question, currentIndex: state.index, maxIndex: _mobileQuestionMaxIndex(question, state) });
        _restoreMobileQuestionDraftState(host, map);
      }
      ${sources.join('\n')}
      window._mobileQuestionNav = _mobileQuestionNav;
      window._mobileQuestionToggleOption = _mobileQuestionToggleOption;
      window.mobile = { host, drafts: _mobileQuestionDrafts, render: (i, m) => { host.innerHTML = _renderMobileQuestionCard({ ...question, currentIndex: i, maxIndex: m }); } };`);
  }, { sources: mobileSources, question: multi });

  await phone.evaluate(() => mobile.render(0, 0));
  const head = phone.locator('.pm-q-head');
  assert.deepEqual(await head.evaluate((el) => [...el.children].map((child) => child.className)), ['pm-q-nav', 'pm-q-progress', 'pm-q-nav'], 'arrows sit before and after the X/X counter');
  assert.equal(await head.locator('.pm-q-progress').innerText(), '1/3');
  assert.equal(await head.locator('[data-pm-q-nav="-1"]').isDisabled(), true);
  assert.equal(await head.locator('[data-pm-q-nav="1"]').isDisabled(), true, 'cannot jump to an unreached step');
  const navBox = await head.locator('[data-pm-q-nav="1"]').boundingBox();
  assert.ok(navBox.width >= 36 && navBox.height >= 36, `touch target ${JSON.stringify(navBox)}`);

  // Answer step 1, pretend Next moved to step 3, then go back and forward.
  await phone.locator('.pm-q-opt').nth(1).click();
  await phone.evaluate(() => {
    mobile.drafts.set('multi', { ...mobile.drafts.get('multi'), index: 2, maxIndex: 2 });
    mobile.render(2, 2);
  });
  assert.equal(await phone.locator('.pm-q-progress').innerText(), '3/3');
  await phone.locator('[data-pm-q-nav="-1"]').click();
  await phone.locator('[data-pm-q-nav="-1"]').click();
  assert.equal(await phone.locator('.pm-q-progress').innerText(), '1/3');
  assert.equal(await phone.locator('.pm-q-opt.selected').innerText(), 'Japanese', 'earlier answer survives navigation');
  assert.equal(await phone.locator('[data-pm-q-nav="1"]').isDisabled(), false, 'forward arrow returns to reached steps');
  await phone.locator('.pm-q-opt').nth(2).click();
  await phone.locator('[data-pm-q-nav="1"]').click();
  await phone.locator('[data-pm-q-nav="1"]').click();
  assert.equal(await phone.locator('.pm-q-progress').innerText(), '3/3');
  assert.equal(await phone.locator('[data-pm-q-nav="1"]').isDisabled(), true);
  assert.deepEqual(await phone.evaluate(() => mobile.drafts.get('multi').selected.lang), ['French'], 'changed answer is kept');

  console.log('PASS desktop select→Submit for single cards, click-advance until final step, arrow-key browse, bounded ‹ › nav, card above composer at composer width, typed answer exclusivity, Enter/number keys, Skip only when optional; mobile ‹ X/X › nav keeps and edits earlier answers');
} finally {
  await browser.close();
}
