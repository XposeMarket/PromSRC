// Every card that asks for something: one title, at most one line, the exact thing, two buttons.
// Runs the shipped renderers and styles in a real browser, once per surface.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { askPage, pageSource } from './lib/ask-page.mjs';

const pending = (approvalKind, more) => ({ id: `a-${approvalKind}`, status: 'pending', approvalKind, riskScore: 8, policyTier: 'commit', oneShot: false, ...more });
const review = { kind: 'post', text: 'First line\n\n<img src=x onerror=alert(1)>', platform: 'X', account: '@example', visibility: 'Everyone', timing: 'Now', media: [{ kind: 'image', path: 'https://evil.example/x.png' }] };
// [record, title, note, what is visible before More, buttons]
const CARDS = [
  [pending('command', { toolArgs: { command: 'npm test' }, commandBoundary: { scope: 'workspace' } }), 'Run this command?', '', 'npm test', ['Deny', 'Allow']],
  [pending('command', { toolArgs: { command: 'robocopy' }, commandBoundary: { scope: 'external', externalPaths: ['C:\\Users\\me\\Documents', 'D:\\Backups'] } }), 'Run this outside your workspace?', 'Uses Documents and D:\\Backups', 'robocopy', ['Deny', 'Allow']],
  [pending('elevated_command', { toolArgs: { command: 'net stop spooler' } }), 'Run as administrator?', '', 'net stop spooler', ['Deny', 'Allow']],
  [pending('final_action', { finalAction: { actionKind: 'post', targetLabel: 'Post', summary: 'Publish it', contentReview: review } }), 'Post this to X?', '@example, visible to everyone', review.text, ['Cancel', 'Post']],
  [pending('final_action', { finalAction: { actionKind: 'purchase', summary: '$42.10 at Example' } }), 'Place this order?', '$42.10 at Example', '', ['Cancel', 'Place order']],
  [pending('remote_computer', { remoteComputer: { type: 'join', title: 'Add G5?', note: 'Only if G5 shows this same code.', summary: 's', detail: '123-456', facts: ['Access: Same as the person signed in there'] } }), 'Add G5?', 'Only if G5 shows this same code.', '123-456', ['Deny', 'Add']],
  [pending('remote_computer', { remoteComputer: { type: 'chat', title: 'Use G5 in this chat?', note: 'For 8 hours, with your full access there', summary: 'Run the tests', detail: 'npm test', facts: ['Covers: More commands'], files: ['a.js'] } }), 'Use G5 in this chat?', 'For 8 hours, with your full access there', 'npm test', ['Deny', 'Allow']],
  [pending('dev_source_edit', { reason: 'Fix the menu', devSourceEdit: { allowedFiles: ['a.js', 'b.js'] } }), 'Edit Prometheus?', 'Fix the menu. 2 files.', '', ['Deny', 'Allow']],
  [pending('dev_apply_live', { devApplyLive: { files: ['a.js', 'b.js', 'c.js'] } }), 'Restart to apply changes?', '3 files, checked and ready', '', ['Not now', 'Restart']],
  [pending('tool', { toolName: 'git_push', toolArgs: { branch: 'fix/lap-timer' } }), 'Push fix/lap-timer to GitHub?', '', '', ['Deny', 'Allow']],
  // A tool nobody wrote a sentence for still shows its name and what it was given.
  [pending('tool', { toolName: 'connector_example_send', toolArgs: { to: 'someone' } }), 'Use example send?', '', 'to: someone', ['Deny', 'Allow']],
];

const browser = await chromium.launch({ headless: true });
try {
  for (const phone of [false, true]) {
    const where = phone ? 'phone' : 'desktop';
    const changes = [];
    const { page, errors } = await askPage(browser, {
      phone, styles: phone ? ['mobile.css'] : ['base.css', 'components.css'], body: '<div id="host" class="ask-box"></div>',
      modules: ['features/approvals/ask-card.js', 'features/approvals/approval-ask.js', 'features/approvals/desktop-approval.js', 'components/ContentReview.js'],
      api: (request, url) => { changes.push([url.pathname, request.postDataJSON()]); return { success: true }; },
    });
    const card = page.locator('.ask-card');
    const show = (record, id = record.id) => page.evaluate(([record, id]) => {
      document.querySelector('#host').innerHTML = renderApprovalAsk({ ...record, id }, (action) => `onclick="answered = '${action}'"`);
    }, [record, id]);

    for (const [index, [record, title, note, body, buttons]] of CARDS.entries()) {
      await show(record, `${where}-${index}`);
      assert.equal(await card.locator('.ask-title').innerText(), title, `${where}: ${title}`);
      assert.equal(await card.locator('.ask-note').innerText({ timeout: 500 }).catch(() => ''), note, `${where}: the line under ${title}`);
      assert.deepEqual(await card.locator('.ask-foot .ask-btn').allInnerTexts(), buttons, `${where}: buttons of ${title}`);
      if (body) assert.ok((await card.innerText()).includes(body), `${where}: ${title} hides what is being agreed to`);
      assert.doesNotMatch(await card.innerText(), /\brisk\b|\d\/10|pending|COMMIT/i, `${where}: ${title} still shows internals`);
      const box = await card.locator('.ask-yes').boundingBox();
      assert.ok(box.height >= (phone ? 44 : 32), `${where}: ${title} button is ${box.height}px tall`);
      await card.locator('.ask-yes').click();
      assert.equal(await page.evaluate(() => window.answered), 'approve');
      await card.locator('.ask-foot .ask-no').click();
      assert.equal(await page.evaluate(() => window.answered), 'deny');
    }

    // Longer permissions sit under More, and only when the gateway can keep them.
    await show(CARDS[0][0], 'more');
    assert.equal(await card.getByText('Always allow').isVisible(), false, 'a longer permission is offered up front');
    await card.locator('.ask-more').click();
    await card.getByText('Always allow').click();
    assert.equal(await page.evaluate(() => window.answered), 'approve_always');
    await show(CARDS[0][0], 'more');
    assert.equal(await card.getByText('Always allow').isVisible(), true, 'a repaint closed More');
    for (const once of [{ ...CARDS[0][0], oneShot: true }, CARDS[2][0], CARDS[6][0]]) {
      await show(once, `once-${once.approvalKind}`);
      assert.equal(await card.getByText('Always allow').count(), 0, `${once.approvalKind} cannot be remembered`);
    }
    // Everything the owner agrees to is reachable, whatever its length.
    const files = Array.from({ length: 60 }, (_, i) => `src/file-${i}.js`);
    await show(pending('dev_source_edit', { devSourceEdit: { allowedFiles: files } }), 'long');
    await card.locator('.ask-more').click();
    for (const file of files) assert.ok((await card.textContent()).includes(file), `${file} is not shown`);

    // "Always allow" for a page or window says which one.
    await show(pending('tool', { toolName: 'browser_click', toolArgs: { element: 'Continue' }, commandBoundary: { scope: 'workspace' }, scopedTarget: 'Checkout (https://shop.example)' }), 'where');
    await card.locator('.ask-more').click();
    assert.ok(await card.getByText('Checkout (https://shop.example)').isVisible(), 'what a longer permission covers is not shown');

    // A post: the text is text, outside media is dropped, and unsent changes hold the answer back.
    await show(CARDS[3][0], 'post');
    assert.equal(await card.locator('img').count(), 0, 'text or an outside address became an image');
    await card.locator('.ask-more').click();
    await card.locator('[data-content-review-edit]').click();
    await card.locator('textarea').fill('Shorter please');
    await page.evaluate(() => { window.answered = ''; });
    await card.locator('.ask-yes').click();
    assert.equal(await page.evaluate(() => window.answered), '', 'an old version was approved while changes were being written');
    if (phone) {
      // Saying "approve" follows the same rule as the button.
      const voice = /const _approveVoiceApproval = (async [\s\S]*?\n  \});/.exec(pageSource('mobile/mobile-voice-page.js').replace(/\r\n/g, '\n'))[1];
      const said = await page.evaluate(async (source) => {
        const seen = [];
        window.eval(`var _activeApprovalId = 'post', _activeVoiceCommandApprovalId = null, approvalCard = null, _setStatus = () => {}, _hideVoiceApproval = () => {};`);
        window.context = { approveMobileApproval: async (id) => seen.push(id), pmToast: (message) => seen.push(message) };
        const approve = window.eval(`(${source})`);
        await approve('');
        document.querySelector('[data-content-review-editor]').hidden = true;
        await approve('');
        document.querySelector('[data-content-review-editor]').hidden = false;
        return seen;
      }, voice);
      assert.deepEqual(said, ['Send your changes or cancel first.', 'post']);
    }
    await show(CARDS[3][0], 'post');
    assert.equal(await card.locator('textarea').inputValue(), 'Shorter please', 'a repaint lost the changes');
    await card.locator('[data-content-review-send]').click();
    await card.getByText('Nothing was posted').waitFor();
    assert.deepEqual(changes, [['/api/approvals/post/content-changes', { feedback: 'Shorter please' }]]);

    // The desktop answer carries the scope the button promised, and an id cannot break out of it.
    if (!phone) {
      const calls = await page.evaluate((record) => {
        const seen = [];
        window.answer = (...args) => seen.push(args);
        document.querySelector('#host').innerHTML = renderDesktopApproval({ ...record, id: 'a");x("' }, { resolver: 'answer' });
        document.querySelectorAll('.ask-btn, .ask-line').forEach((button) => button.click());
        return seen;
      }, CARDS[0][0]);
      const at = (action) => `/api/approvals/${encodeURIComponent('a");x("')}/${action}`;
      assert.deepEqual(calls, [['a");x("', 'approve_session', at('approve'), 'session'], ['a");x("', 'approve_always', at('approve'), 'always'], ['a");x("', 'deny', at('deny')], ['a");x("', 'approve', at('approve')]]);
    }

    // Answered, it is one quiet line.
    assert.match(await page.evaluate((record) => approvalReceipt(record, 'approved').replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, ' '), CARDS[0][0]), /^\s*Allowed\s+Run this command\s*$/);
    assert.equal(await page.evaluate((record) => approvalReceipt(record, 'pending'), CARDS[0][0]), '');
    assert.deepEqual(errors, [], `${where} page errors`);
    await page.close();
  }

  // The Tasks page asks with the same cards.
  const sent = [];
  const { page, errors } = await askPage(browser, {
    styles: ['base.css', 'components.css', 'pages.css'], body: '<main></main>', modules: ['features/tasks/task-asks.js'],
    api: async (request, url) => { sent.push([url.pathname, request.postDataJSON()]); await new Promise((done) => setTimeout(done, 300)); return { success: true }; },
  });
  await page.evaluate(() => {
    const entries = [
      { id: 'v', kind: 'video_approval', source: 'Race recap', item: { id: 'v', payload: { id: 'run 1', quotedUsd: 2.4, summary: 'Eight seconds' } } },
      { id: 't', kind: 'team_escalation', source: 'Launch team', item: { id: 't', payload: { teamId: 'launch', content: 'Which venue first?' } } },
    ];
    const main = document.querySelector('main');
    main.innerHTML = entries.map((entry) => taskAskHtml(entry)).join('');
    window.done = 0; window.failed = [];
    wireTaskAsks(main, entries, { open: (entry) => { window.opened = entry.id; }, done: () => { window.done += 1; }, fail: (message) => window.failed.push(message) });
  });
  await page.getByRole('button', { name: 'Spend $2.40' }).click();
  await page.waitForFunction(() => window.done === 1);
  const submit = page.getByRole('button', { name: 'Submit' });
  assert.equal(await submit.isDisabled(), true, 'an empty reply can be sent');
  await page.getByPlaceholder('Type your answer').fill('Start with the Anthem');
  await submit.click();
  await page.getByPlaceholder('Type your answer').press('End');
  await page.keyboard.type('!');
  assert.equal(await submit.isDisabled(), true, 'the same reply can be sent twice');
  await page.waitForFunction(() => window.done === 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[0][0], '/api/video-approvals/run%201/approve');
  assert.equal(sent[1][0], '/api/teams/launch/chat');
  assert.ok(JSON.stringify(sent[1][1]).includes('Start with the Anthem'));
  await page.getByText('Race recap').click();
  assert.equal(await page.evaluate(() => window.opened), 'v');
  assert.deepEqual([errors, await page.evaluate(() => window.failed)], [[], []]);
  console.log('PASS ask cards: titles, one line, exact content, buttons, More, scopes, drafts, receipts and Tasks on desktop and phone');
} finally {
  await browser.close();
}
