// Question card step rules and navigation, exercised in a real browser.
// Desktop: single-question cards select then Submit; multi-question cards
// advance on single-select clicks until the final step, which waits for
// Submit; ‹ › arrows revisit reached steps; the card floats above the
// composer as its own surface. Mobile: ‹ › around the X/X counter revisit
// reached steps and keep earlier answers.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { askPage, pageFunction, pageSource } from './lib/ask-page.mjs';

const renderer = pageSource('mobile/mobile-chat-renderer-runtime.js');
const pages = pageSource('mobile/mobile-pages.js');
const mobileSources = [
  pageFunction(renderer, '_renderMobileQuestionCard'),
  ...['_captureMobileQuestionDraftState', '_restoreMobileQuestionDraftState', '_syncMobileQuestionControls', '_mobileQuestionRememberDraft', '_mobileQuestionStepIndex', '_mobileQuestionMaxIndex', '_mobileQuestionNav', '_mobileQuestionToggleOption'].map((name) => pageFunction(pages, name)),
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
const permission = { id: 'perm', sessionId: 's1', status: 'pending', questions: [
  { id: 'site_permission_1', label: 'Site permission: maps.example wants to know your location. Allow it?', mode: 'single_select', options: ['Allow this time', 'Always allow maps.example', 'Block'], allowOther: false, required: true },
] };
const login = { id: 'login', sessionId: 's1', status: 'pending', loginHandoff: { site: 'Example', url: 'https://example.com' }, questions: [
  { id: 'login', label: 'Log in', mode: 'single_select', options: ["I'm logged in", 'Skip'], allowOther: false, required: true },
] };

const browser = await chromium.launch({ headless: true });
try {
  // ── Desktop ────────────────────────────────────────────────────────────
  const { page, errors } = await askPage(browser, {
    styles: ['base.css', 'components.css', 'desktop-composer-shelf.css'], modules: ['features/chat/questions/desktop-question-view.js'],
    body: `<div id="chat-view" style="position:relative;width:1000px;height:760px;--composer-bg:rgba(40,40,44,.9)">
      <div id="chat-messages"></div>
      <div class="chat-input-area">
        <div id="desktop-composer-shelf"></div>
        <div id="chat-question-popover"></div>
        <div class="chat-input-row"><textarea id="chat-input" rows="1"></textarea></div>
      </div>
    </div>`,
  });
  await page.evaluate((data) => {
    window.view = { renderDesktopQuestionCard, prepareDesktopQuestionOptionChange, desktopQuestionNavTarget, syncDesktopQuestionCardControls, installDesktopQuestionCardInteractions };
    window.data = data;
    window.calls = [];
    window.lastAdvance = null;
    window.handleDesktopQuestionOptionChange = (qid, itemId, mode, input) => {
      window.lastAdvance = view.prepareDesktopQuestionOptionChange(input.closest('.chat-question-card'), itemId, mode);
      calls.push(['change', itemId, window.lastAdvance]);
    };
    window.submitInlinePrometheusQuestion = (id) => calls.push(['submit', id]);
    window.cancelInlinePrometheusQuestion = (id) => calls.push(['cancel', id]);
    window.answerInlinePrometheusQuestion = (id, option) => calls.push(['answer', id, option]);
    window.openDesktopLoginHandoff = (id) => calls.push(['open', id]);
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
  }, { single, multi, optional, permission, login });

  // Single question: select, then Submit. Never auto-submits.
  await page.evaluate(() => show('single', { currentIndex: 0, maxIndex: 0 }));
  const card = page.locator('#chat-question-popover .chat-question-card');
  assert.equal(await card.locator('[data-question-nav]').count(), 0, 'single question has no step arrows');
  assert.equal(await card.locator('.ask-title').innerText(), 'Which skill would you pick?');
  assert.equal(await card.locator('.ask-yes').innerText(), 'Submit');
  assert.equal(await card.getAttribute('data-question-auto-advance'), '0');
  assert.equal(await card.locator('.ask-yes').isDisabled(), true, 'Submit starts disabled');
  assert.deepEqual(await card.locator('.ask-key b').allInnerTexts(), ['1', '2', '3']);
  await card.locator('.ask-opt').nth(1).click();
  assert.equal(await card.locator('.ask-opt input').nth(1).isChecked(), true);
  assert.equal(await page.evaluate(() => window.lastAdvance), false, 'single question never advances on click');
  assert.equal(await page.evaluate(() => calls.some(([kind]) => kind === 'submit')), false, 'click does not submit');
  assert.equal(await card.locator('.ask-yes').isDisabled(), false, 'Submit enables after a selection');

  // Card floats above the composer as its own surface, same width.
  const geometry = await page.evaluate(() => {
    const host = document.getElementById('chat-question-popover').getBoundingClientRect();
    const composer = document.querySelector('.chat-input-area').getBoundingClientRect();
    const style = getComputedStyle(document.getElementById('chat-question-popover'));
    return { hostBottom: host.bottom, composerTop: composer.top, hostLeft: host.left, composerLeft: composer.left, hostWidth: host.width, composerWidth: composer.width, position: style.position, radius: style.borderTopLeftRadius };
  });
  assert.equal(geometry.position, 'absolute');
  assert.ok(geometry.composerTop - geometry.hostBottom >= 7 && geometry.composerTop - geometry.hostBottom <= 9, `card sits above the composer with a gap: ${JSON.stringify(geometry)}`);
  assert.ok(Math.abs(geometry.hostLeft - geometry.composerLeft) < 1 && Math.abs(geometry.hostWidth - geometry.composerWidth) < 1, `card matches composer width: ${JSON.stringify(geometry)}`);
  assert.notEqual(geometry.radius, '0px');

  // Typing your own response replaces the single-select choice; Enter submits.
  const write = card.locator('[data-question-other="skill"]');
  assert.equal(await write.getAttribute('placeholder'), 'Something else');
  await write.fill('Woodworking');
  assert.equal(await card.locator('.ask-opt input:checked').count(), 0, 'typed answer clears the selected option');
  assert.equal(await card.locator('.ask-yes').isDisabled(), false);
  await write.press('Enter');
  assert.deepEqual(await page.evaluate(() => calls.filter(([kind]) => kind === 'submit')), [['submit', 'single']], 'Enter in the answer field submits');
  await write.fill('');
  assert.equal(await card.locator('.ask-yes').isDisabled(), true, 'clearing the only answer disables Submit');
  await card.locator('.ask-opt').first().click();
  await card.locator('.ask-opt input').first().focus();
  await page.keyboard.press('3');
  assert.equal(await card.locator('.ask-opt input').nth(2).isChecked(), true, 'number keys pick options');

  // Multi question, step 1 of 3: click advances; arrows bounded by reached steps.
  await page.evaluate(() => show('multi', { currentIndex: 0, maxIndex: 0 }));
  assert.equal(await card.locator('.pq-progress').innerText(), '1 of 3');
  assert.equal(await card.locator('.ask-yes').innerText(), 'Next');
  assert.equal(await card.getAttribute('data-question-auto-advance'), '1');
  assert.equal(await card.locator('[data-question-nav="prev"]').isDisabled(), true);
  assert.equal(await card.locator('[data-question-nav="next"]').isDisabled(), true, 'cannot skip ahead to an unreached step');
  await card.locator('.ask-opt').nth(2).click();
  assert.equal(await page.evaluate(() => window.lastAdvance), true, 'non-final single-select click advances');
  // Arrow keys browse the radio group without advancing.
  await page.evaluate(() => show('multi', { currentIndex: 0, maxIndex: 0 }));
  await card.locator('.ask-opt').first().click();
  await card.locator('.ask-opt input').first().focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await card.locator('.ask-opt input').nth(1).isChecked(), true);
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
  assert.equal(await card.locator('.ask-opt input[type="checkbox"]').count(), 3);
  await card.locator('.ask-opt').first().click();
  assert.equal(await page.evaluate(() => window.lastAdvance), false);

  // Final step: Submit, both arrows reflect position.
  await page.evaluate(() => show('multi', { currentIndex: 2, maxIndex: 2 }));
  assert.equal(await card.locator('.pq-progress').innerText(), '3 of 3');
  assert.equal(await card.locator('.ask-yes').innerText(), 'Submit');
  assert.equal(await card.getAttribute('data-question-auto-advance'), '0');
  assert.equal(await card.locator('[data-question-nav="prev"]').isDisabled(), false);
  assert.equal(await card.locator('[data-question-nav="next"]').isDisabled(), true);
  assert.equal(await card.locator('[data-question-text="notes"]').getAttribute('placeholder'), 'Type your answer');

  // Optional question: the button reads Skip until there is an answer.
  await page.evaluate(() => show('optional', { currentIndex: 0 }));
  assert.equal(await card.locator('.ask-yes').innerText(), 'Skip');
  assert.equal(await card.locator('.ask-yes').isDisabled(), false);
  await card.locator('[data-question-close]').click();
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ['cancel', 'opt']);

  await card.locator('.ask-opt').first().click();
  assert.equal(await card.locator('.ask-yes').innerText(), 'Submit');

  // A website permission and a login are one tap: the button is the answer.
  await page.evaluate(() => show('permission', { currentIndex: 0 }));
  assert.equal(await card.locator('.ask-title').innerText(), 'Share your location?');
  assert.equal(await card.locator('.ask-note').innerText(), 'maps.example');
  assert.deepEqual(await card.locator('.ask-foot .ask-btn').allInnerTexts(), ['Block', 'Allow once']);
  await card.locator('.ask-yes').click();
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ['answer', 'perm', 0]);
  await card.locator('.ask-more').click();
  await card.getByText('Always allow maps.example').click();
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ['answer', 'perm', 1]);
  await page.evaluate(() => show('login', { currentIndex: 0 }));
  assert.deepEqual([await card.locator('.ask-title').innerText(), await card.locator('.ask-foot .ask-btn').allInnerTexts()], ['Log in to Example', ['Skip', 'Open browser']]);
  await card.locator('.ask-yes').click();
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ['open', 'login']);
  assert.deepEqual(errors, []);

  // ── Mobile ─────────────────────────────────────────────────────────────
  const { page: phone, errors: phoneErrors } = await askPage(browser, {
    phone: true, styles: ['mobile.css', 'mobile-composer-stack.css'], modules: ['features/approvals/ask-card.js', 'features/chat/questions/question-ask.js', 'features/chat/questions/question-submit.js'],
    body: '<form id="pm-composer" class="pm-composer has-pending-question"><div id="pm-mobile-question-popover" class="pm-mobile-question-popover"></div></form>',
  });
  await phone.evaluate(({ sources, question }) => {
    window.eval(`const _mobileQuestionDrafts = new Map();
      const _normalizeMobileQuestion = q => q;
      const _pmCssEscape = s => CSS.escape(s);
      const _clearMobileQuestionValidationToast = () => {};
      const __pmChat = { activeSessionId: 's1' };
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
  const head = phone.locator('.ask-head');
  assert.deepEqual(await head.locator('.ask-steps').evaluate((el) => [...el.children].map((child) => child.getAttribute('aria-label') || child.innerText)), ['Previous question', '1 of 3', 'Next question'], 'arrows sit before and after the counter');
  assert.equal(await head.locator('.pm-q-progress').innerText(), '1 of 3');
  assert.equal(await head.locator('[data-pm-q-nav="-1"]').isDisabled(), true);
  assert.equal(await head.locator('[data-pm-q-nav="1"]').isDisabled(), true, 'cannot jump to an unreached step');
  // The finger-sized target is larger than the icon, without moving anything.
  const target = await head.locator('[data-pm-q-nav="1"]').evaluate((el) => { const icon = el.getBoundingClientRect(), pad = getComputedStyle(el, '::after'); return [icon.width - parseFloat(pad.left) - parseFloat(pad.right), icon.height - parseFloat(pad.top) - parseFloat(pad.bottom)]; });
  assert.ok(target[0] >= 32 && target[1] >= 40, `touch target ${target}`);
  assert.equal(await phone.locator('[data-pm-q-submit]').innerText(), 'Next');
  assert.equal(await phone.locator('[data-pm-q-submit].is-waiting').count(), 1, 'Next waits for an answer');

  // Answer step 1, pretend Next moved to step 3, then go back and forward.
  await phone.locator('.pm-q-opt').nth(1).click();
  assert.equal(await phone.locator('[data-pm-q-submit].is-waiting').count(), 0);
  await phone.evaluate(() => {
    mobile.drafts.set('multi', { ...mobile.drafts.get('multi'), index: 2, maxIndex: 2 });
    mobile.render(2, 2);
  });
  assert.equal(await phone.locator('.pm-q-progress').innerText(), '3 of 3');
  await phone.locator('[data-pm-q-nav="-1"]').click();
  await phone.locator('[data-pm-q-nav="-1"]').click();
  assert.equal(await phone.locator('.pm-q-progress').innerText(), '1 of 3');
  assert.equal(await phone.locator('.pm-q-opt.selected > span:last-child').innerText(), 'Japanese', 'earlier answer survives navigation');
  assert.equal(await phone.locator('[data-pm-q-nav="1"]').isDisabled(), false, 'forward arrow returns to reached steps');
  await phone.locator('.pm-q-opt').nth(2).click();
  await phone.locator('[data-pm-q-nav="1"]').click();
  await phone.locator('[data-pm-q-nav="1"]').click();
  assert.equal(await phone.locator('.pm-q-progress').innerText(), '3 of 3');
  assert.equal(await phone.locator('[data-pm-q-nav="1"]').isDisabled(), true);
  assert.deepEqual(await phone.evaluate(() => mobile.drafts.get('multi').selected.lang), ['French'], 'changed answer is kept');

  assert.deepEqual(phoneErrors, []);
  console.log('PASS desktop select→Submit for single cards, click-advance until final step, arrow-key browse, bounded ‹ › nav, card above composer at composer width, typed answer exclusivity, Enter/number keys, Skip only when optional, one-tap permission and login; mobile step nav keeps and edits earlier answers');
} finally {
  await browser.close();
}
