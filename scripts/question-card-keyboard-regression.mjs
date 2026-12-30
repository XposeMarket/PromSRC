import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { askPage, pageFunction as fn, pageSource } from './lib/ask-page.mjs';
const pages = pageSource('mobile/mobile-pages.js');
const runtime = pageSource('mobile/mobile-chat-page-runtime.js');
const renderer = pageSource('mobile/mobile-chat-renderer-runtime.js');
const teams = pageSource('mobile/mobile-teams-pages.js');
assert.match(teams, /enterkeyhint="enter"/);
assert.match(runtime, /composerFocused = document.activeElement === input\s*\|\| _isQuestionKeyboardTarget\(document.activeElement\)/);
assert.match(runtime, /const _isKeyboardComposerTarget =[\s\S]*?\|\| _isQuestionKeyboardTarget\(target\)/);
assert.match(runtime, /--pm-question-available-height/);
assert.match(runtime, /form\?\.style.removeProperty\('--pm-question-available-height'\)/);
const keySource = teams.match(/input\?\.addEventListener\('keydown', \(event\) => \{([\s\S]*?)\n  \}\);/)[1];
const browser = await chromium.launch({ headless: true });
try {
  const { page } = await askPage(browser, {
    phone: true, styles: ['mobile.css', 'mobile-composer-stack.css'], modules: ['features/approvals/ask-card.js', 'features/chat/questions/question-ask.js', 'features/chat/questions/question-submit.js'],
    body: '<main class="pm-app"><form id="pm-composer" class="pm-composer has-pending-question"><div id="pm-mobile-question-popover" class="pm-mobile-question-popover" hidden></div></form></main>',
  });
  const sources = [fn(renderer, '_renderMobileQuestionCard'), ...['_mobileQuestionToggleOption', '_syncMobileQuestionControls', '_mobileQuestionRememberDraft', '_captureMobileQuestionDraftState', '_restoreMobileQuestionDraftState', '_mobileQuestionStepIndex', '_mobileQuestionMaxIndex', '_paintMobileQuestionComposerPopover'].map(n => fn(pages, n)), fn(runtime, '_isQuestionKeyboardTarget'), fn(runtime, '_revealQuestionInput')];
  await page.evaluate(({ sources, keySource }) => {
    window.eval(`const _mobileQuestionDrafts = new Map();
      const _normalizeMobileQuestion = q => q;
      const _pmCssEscape = s => CSS.escape(s);
      const _clearMobileQuestionValidationToast = () => {};
      const questionHost = document.querySelector('#pm-mobile-question-popover');
      ${sources.join('\n')}
      window.fixture = { host: questionHost, drafts: _mobileQuestionDrafts, paint: _paintMobileQuestionComposerPopover, capture: _captureMobileQuestionDraftState, restore: _restoreMobileQuestionDraftState, reveal: _revealQuestionInput, isTarget: _isQuestionKeyboardTarget };
      window._mobileQuestionToggleOption = _mobileQuestionToggleOption;
      window._mobileQuestionRememberDraft = _mobileQuestionRememberDraft;`);
    fixture.question = { id: 'test-q', status: 'pending', questions: [{ id: 'choice', mode: 'single_select', label: 'Choose the question-card behavior', options: ['Keep the visible checks smooth while selecting an option', 'Preserve the current answer'], allowOther: true }, { id: 'text', mode: 'text', label: 'Add a multiline answer' }] };
    fixture.paint(fixture.host, document.querySelector('#pm-composer'), fixture.question, 0, {}, 'test');
    fixture.key = new Function('event', 'form', keySource);
  }, { sources, keySource });
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const box = await page.locator('#pm-composer').boundingBox();
    assert.ok(Math.abs(box.x - 10) < 1 && Math.abs(box.width - (width - 20)) < 1, `expanded width ${width}: ${JSON.stringify(box)}`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const option = page.locator('.pm-q-opt').first();
  const before = await option.boundingBox();
  assert.notEqual(await page.locator('.ask-key').first().evaluate((el) => getComputedStyle(el).transitionDuration), '0s');
  await option.click();
  assert.equal(await option.getAttribute('aria-pressed'), 'true');
  assert.equal(await option.locator('svg').isVisible(), true, 'the number becomes a check');
  const after = await option.boundingBox();
  assert.equal(after.height, before.height, 'selecting must not reflow label');
  await page.evaluate(() => { fixture.original = fixture.host.firstElementChild; fixture.paint(fixture.host, document.querySelector('#pm-composer'), fixture.question, 0, {}, 'test'); });
  assert.equal(await page.evaluate(() => fixture.original === fixture.host.firstElementChild), true, 'same-question refresh retains DOM');
  await option.click();
  assert.equal(await option.getAttribute('aria-pressed'), 'false', 'selection reversible');
  const other = page.locator('[data-pm-q-other]');
  assert.equal(await other.getAttribute('enterkeyhint'), 'enter');
  assert.equal(await other.isVisible(), true, 'your own answer needs no extra tap');
  await other.focus();
  await other.fill('First line\nSecond line\nThird line');
  await page.evaluate(() => {
    const field = document.querySelector('[data-pm-q-other]');
    _mobileQuestionRememberDraft(field);
    fixture.saved = fixture.capture(fixture.host);
    fixture.originalField = field;
    fixture.paint(fixture.host, document.querySelector('#pm-composer'), fixture.question, 0, fixture.saved, 'test');
  });
  assert.ok((await other.boundingBox()).height > 60, 'a long answer grows its field');
  assert.equal(await page.evaluate(() => fixture.originalField === document.activeElement), true, 'refresh keeps focused textarea');
  assert.equal(await other.inputValue(), 'First line\nSecond line\nThird line');
  await page.evaluate(() => {
    fixture.paint(fixture.host, document.querySelector('#pm-composer'), fixture.question, 1, {}, 'test');
    fixture.paint(fixture.host, document.querySelector('#pm-composer'), fixture.question, 0, fixture.saved, 'test');
  });
  assert.equal(await other.inputValue(), 'First line\nSecond line\nThird line', 'step roundtrip retains newlines');
  assert.equal(await page.evaluate(() => fixture.isTarget(document.querySelector('[data-pm-q-other]'))), true);
  await page.evaluate(() => {
    const form = document.querySelector('#pm-composer');
    form.style.setProperty('--pm-question-available-height', '220px');
    fixture.host.scrollTop = 0;
    fixture.reveal(document.querySelector('[data-pm-q-other]'));
  });
  assert.ok((await page.locator('#pm-composer').boundingBox()).height <= 222, 'keyboard viewport cap');
  assert.ok(await page.evaluate(() => fixture.host.scrollTop > 0), 'reveal scrolls inside the card');
  const keys = await page.evaluate(() => {
    let sent = 0, prevented = 0; const form = { requestSubmit: () => sent++ };
    const event = { key: 'Enter', preventDefault: () => prevented++ };
    fixture.key(event, form); const plain = [sent, prevented];
    fixture.key({ ...event, ctrlKey: true }, form);
    fixture.key({ ...event, ctrlKey: true, isComposing: true }, form);
    return { plain, sent, prevented };
  });
  assert.deepEqual(keys, { plain: [0, 0], sent: 1, prevented: 1 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.locator('.ask-key').first().evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  console.log('PASS: responsive card width, visible animated checks, stable selection/refresh DOM, multiline drafts, viewport cap/reveal, Return and IME, reduced motion');
} finally { await browser.close(); }
