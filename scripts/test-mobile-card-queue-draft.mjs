import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

// Run the shipped card bridge, busy-send branch and durable queue in a phone-sized
// browser. Replace the gateway and chat shell only; no real chat receives a send.
const read = path => readFileSync(new URL('../web-ui/src/' + path, import.meta.url), 'utf8');
const src = read('mobile/mobile-chat-page-runtime.js');
const start = src.indexOf('    const enqueueDurably = async (sid,');
const end = src.indexOf('    const retryingQueueReceipt', start);
assert.ok(start > 0 && end > start);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await page.route('http://localhost/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path !== '/') return route.fulfill({contentType: 'text/javascript', body: read(path.slice(1))});
    return route.fulfill({contentType: 'text/html', body: `<meta name="viewport" content="width=device-width,initial-scale=1"><main></main><textarea>My unrelated draft</textarea><output></output>`});
  });
  await page.goto('http://localhost/');
  await page.evaluate(async branch => {
    const { installPromCards } = await import('/cards/card-runtime.js');
    const { createMobileDurableQueue } = await import('/mobile/mobile-durable-queue.js');
    const { renderInteractiveCard } = await import('/cards/cards-interactive.js');
    const input = document.querySelector('textarea');
    const posts = window.posts = []; window.steers = [];
    const sid = 'chat'; const sendGatewayId = 'test'; let active = true;
    const filesOnDraft = [{ name: 'draft-only.txt' }];
    const durableQueue = createMobileDurableQueue({runtimeId: () => 'test-run', report: msg => { throw new Error(msg); }, target: () => ({sessionId:sid, gatewayId:sendGatewayId}), pinFetch: () => async (_path, opts) => {
      if (window.leave) active = false;
      if (!opts) return {items: []};
      const item = JSON.parse(opts.body); if (item.action) { window.steers.push(item.id); return {items: []}; }
      posts.push(item); return {items: [], id: item.id};
    }});
    const __pmChat = {}; const selectedSkillIds = [], excludedSkillIds = [];
    const stillInChat = () => active; const _pmGetComposerValue = () => input.value;
    const getPendingAttachments = () => filesOnDraft; const composerAttachments = [...filesOnDraft];
    const { shouldAutoSteerBusyTurn } = await import('/features/chat/runtime/busy-composer-mode.js');
    const { forgetUploadSend, handOverUploadSend } = await import('/mobile/mobile-upload-progress.js');
    const rememberSend = () => null, restoreDraft = () => {}, protectStop = () => {}; // cards carry no uploads
    window.prefReads = 0;
    const { shouldSteerBusySend } = await import('/mobile/mobile-send-hold-menu.js');
    const locallyBusy = true, pinMobileGatewayFetch = () => async () => { window.prefReads += 1; return { session: { busyComposerMode: window.testMode } }; };
    const pmToast = msg => {document.querySelector('output').textContent = msg};
    window.__pmMobileSendMessage = async (msg, options = {}) => {
      const files = options.attachments || filesOnDraft;
      return eval(`(async () => { ${branch}; return enqueueDurably(sid); })()`);
    };
    document.querySelector('main').innerHTML = renderInteractiveCard('followups','test',JSON.stringify(['First prompt','Second prompt','Leave chat']));
    installPromCards();
  }, src.slice(start,end));
  await page.getByText('First prompt',{exact:true}).tap();
  await page.waitForSelector('button.sent');
  await page.evaluate(() => { window.testMode = 'steer' });
  await page.getByText('Second prompt',{exact:true}).tap();
  await page.waitForFunction(() => document.querySelectorAll('button.sent').length === 2);
  await page.waitForFunction(() => window.steers.length === 1);
  assert.deepEqual(await page.evaluate(() => steers), [await page.evaluate(() => posts[1].id)]);
  assert.deepEqual(await page.evaluate(() => posts.map(p => [p.message,p.attachments])), [['First prompt',[]],['Second prompt',[]]]);
  assert.equal(await page.locator('textarea').inputValue(),'My unrelated draft');
  // Hold-Send override: one message goes the other way and skips the settings read.
  const reads = await page.evaluate(() => window.prefReads);
  await page.evaluate(() => window.__pmMobileSendMessage('Forced queue', { busyAction: 'queue', fromCard: true, attachments: [] }));
  assert.equal(await page.evaluate(() => steers.length), 1, 'queue override in steer mode must not steer');
  await page.evaluate(() => { window.testMode = 'queue' });
  await page.evaluate(() => window.__pmMobileSendMessage('Forced steer', { busyAction: 'steer', fromCard: true, attachments: [] }));
  assert.deepEqual(await page.evaluate(() => steers.slice(1)), [await page.evaluate(() => posts[3].id)], 'steer override in queue mode steers that receipt');
  assert.equal(await page.evaluate(() => window.prefReads), reads, 'override sends do not read the busy setting');
  assert.equal(await page.locator('textarea').inputValue(),'My unrelated draft');
  if (process.env.CARD_QUEUE_SCREENSHOT) await page.screenshot({path:process.env.CARD_QUEUE_SCREENSHOT});
  await page.evaluate(() => {window.leave=true});
  await page.getByText('Leave chat',{exact:true}).tap();
  await page.waitForFunction(() => document.querySelector('output').textContent.includes('Nothing new was queued'));
  assert.equal(await page.locator('button.sent').count(),2);
  assert.equal(await page.evaluate(() => posts.length),4);
  console.log('PASS: two acknowledged busy-chat card sends, hold-Send queue/steer overrides, draft and files preserved, stale navigation rejected without sent state.');
  // The same delegated controls run in both panes. Reject the first review,
  // then deliver a late acknowledgement after the user has retried.
  await page.evaluate(async () => {
    const { renderInteractiveCard } = await import('/cards/cards-interactive.js');
    const { replyOwner } = await import('/cards/card-utils.js');
    const { hydrateCards } = await import('/cards/card-runtime.js');
    const q = (text, ...labels) => ({ text, choices: labels.map(label => ({ label, reply: `${label}.` })) });
    const group = [q('Route?', 'Fast', 'Scenic'), q('When?', 'Now', 'Later')];
    const last = { role: 'ai', timestamp: 42, _clientRequestId: 'r1' };
    const rendered = { ...last, messageId: 'mobile-request:r1:assistant' };
    window.__pmMobileActiveGatewayId = 'g';
    window.__pmChat = { activeSessionId: 'a', threads: { a: [last] } };
    window.calls = [];
    window.__pmMobileSendMessage = (text, options) => { calls.push({ text, options }); return true; };
    window.draw = () => {
      const row = id => `<section${replyOwner(id, rendered, 'g')}>${renderInteractiveCard('followups','same',JSON.stringify({questions: group, items: ['Map both', 'Find lunch']}))}</section>`;
      document.querySelector('main').innerHTML = `<div id="pm-chat-thread">${row('a')}</div><div id="pm-mobile-side-thread">${row('b')}</div>`;
      document.getElementById('pm-mobile-side-thread').replyHistory = () => [last];
      hydrateCards();
    };
    draw();
  });
  const main = page.locator('#pm-chat-thread');
  const pick = name => main.getByRole('button', { name, exact: true }).tap();
  await pick('Scenic'); await pick('Back');
  assert.equal(await main.locator('[aria-pressed=true]').innerText(), 'Scenic');
  await pick('Fast'); await pick('Now');
  const review = main.locator('textarea');
  assert.equal(await review.inputValue(), 'Fast. Now.');
  await review.fill('Take the highway.');
  await pick('Back'); await pick('Later');
  await page.evaluate(() => draw());
  assert.equal(await review.inputValue(), 'Take the highway.');
  assert.equal(await page.locator('#pm-mobile-side-thread .pc-q-position').innerText(), '1 of 2');
  await pick('Use new answers');
  assert.equal(await review.inputValue(), 'Fast. Later.');
  for (const invalid of ['   ', ' /goal run']) {
    await review.fill(invalid);
    assert.ok(await main.locator('.pc-q-send').isDisabled());
  }
  await review.fill('Leave after lunch.');
  await page.evaluate(() => { __pmChat.activeSessionId = 'b'; draw(); });
  assert.equal(await main.locator('textarea').count(), 0);
  await page.evaluate(() => { __pmChat.activeSessionId = 'a'; draw(); });
  assert.equal(await review.inputValue(), 'Leave after lunch.');
  assert.equal(await page.evaluate(() => calls.length), 0);
  await main.locator('.pc-q-send').evaluate(b => { b.click(); b.click(); });
  assert.deepEqual(await page.evaluate(() => calls.map(c => [c.text, c.options.reply.sessionId, c.options.attachments])), [['Leave after lunch.', 'a', []]]);
  await page.evaluate(() => { calls[0].options.reply.clientRequestId = 'retry'; calls[0].options.onCardRejected(); });
  assert.equal(await review.inputValue(), 'Leave after lunch.');
  await pick('Send reply ↑');
  await page.evaluate(() => calls[0].options.onCardAccepted());
  assert.equal(await page.evaluate(() => calls[1].options.reply.clientRequestId), 'retry');
  assert.ok(await main.locator('.pc-q-send').isDisabled());
  await page.evaluate(() => calls[1].options.onCardAccepted());
  assert.equal(await main.locator('textarea').count(), 0);
  await page.evaluate(() => { window.__pmMobileActiveGatewayId = 'other'; document.querySelector('#pm-mobile-side-thread .pc-q-choice').click(); });
  assert.equal(await page.evaluate(() => calls.length), 2);
  const side = page.locator('#pm-mobile-side-thread');
  const suggest = side.locator('.pc-followup').first();
  await suggest.evaluate(b => b.click()); // stale gateway
  assert.equal(await page.evaluate(() => calls.length), 2);
  await page.evaluate(() => { window.__pmMobileActiveGatewayId = 'g'; draw(); });
  await suggest.tap(); // arrow while the group is still active
  assert.equal(await page.evaluate(() => calls[2].text), 'Map both');
  await page.evaluate(() => calls[2].options.onCardRejected());
  await side.getByRole('button', { name: 'Dismiss questions' }).tap();
  await page.evaluate(() => draw());
  assert.equal(await side.locator('.pc-questions button').count(), 0);
  assert.equal(await side.locator('.pc-followup:visible').count(), 2);
  assert.equal(await page.evaluate(() => calls.length), 3);
  await suggest.evaluate(b => { b.click(); b.click(); });
  assert.deepEqual(await page.evaluate(() => calls.slice(3).map(c => [c.text, c.options.reply.sessionId, c.options.attachments])), [['Map both', 'b', []]]);
  await page.evaluate(() => calls[3].options.onCardAccepted());
  assert.equal(await side.locator('.pc-followup:visible').count(), 0);
  await page.evaluate(async () => {
    delete window.__pmMobileSendMessage;
    window.activeChatSessionId = 'desktop'; window.chatHistory = [{ role: 'assistant', timestamp: 14 }];
    window.sendChat = async () => false;
    const { renderInteractiveCard } = await import('/cards/cards-interactive.js');
    const { replyOwner } = await import('/cards/card-utils.js');
    const spec = {questions: [{text: 'Route?', choices: ['Fast','Scenic']}]};
    document.querySelector('main').innerHTML = `<div id="chat-messages"><div${replyOwner('desktop', chatHistory[0])}>${renderInteractiveCard('followups','single',JSON.stringify(spec))}</div></div>`;
  });
  await page.getByText('Fast', {exact: true}).tap();
  await page.locator('.pc-questions [role=alert]').waitFor();
  await page.evaluate(() => { window.sendChat = async (text, opts) => { calls.push({text}); opts.onAccepted(); }; });
  await page.getByText('Scenic', {exact:true}).tap();
  assert.equal(await page.evaluate(() => calls.at(-1).text), 'Scenic');
  assert.equal(await page.locator('main button').count(), 0);
  console.log('PASS: grouped preview, isolated panes, edit preservation, explicit rebuild, duplicate guard, retry id, stale receipt and one-tap desktop acceptance.');

  // Opening a chat paints the cached reply, then the server copy of the same
  // answer moves its timestamp. The question and suggestions must survive that,
  // a late message id and an inert pane, and leave nothing behind once answered.
  await page.evaluate(async () => {
    const { renderInteractiveCard } = await import('/cards/cards-interactive.js');
    const { replyOwner } = await import('/cards/card-utils.js');
    const { chatTimelineRowSignature } = await import('/features/chat/timeline/weighted-timeline.js');
    const { reconcileKeyedTimelineRows } = await import('/features/chat/timeline/keyed-dom.js');
    const body = JSON.stringify({ questions: [{ text: 'Second round?', choices: ['Yes', 'No'] }], items: ['Show the list'] });
    window.reply = { role: 'ai', timestamp: 100, _clientRequestId: 'open', content: 'Done.\n```followups\n' + body + '\n```' };
    window.__pmMobileActiveGatewayId = 'g';
    window.__pmChat = { activeSessionId: 'open', threads: { open: [reply] } };
    document.querySelector('main').innerHTML = '<div id="pm-chat-thread"></div>';
    window.paintThread = () => reconcileKeyedTimelineRows(document.getElementById('pm-chat-thread'), __pmChat.threads.open.map((m, i) => m.role === 'ai'
      ? `<div${replyOwner('open', m, 'g')} class="pm-msg from-ai" data-pm-row-key="r${i}" data-pm-row-signature="${chatTimelineRowSignature(m)}">${renderInteractiveCard('followups', 'open', body)}</div>`
      : `<div class="pm-msg from-user" data-pm-row-key="r${i}" data-pm-row-signature="${chatTimelineRowSignature(m)}">${m.content}</div>`).join(''));
    window.settle = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    paintThread(); await settle();
  });
  const visible = () => page.locator('main button:visible').allInnerTexts().then(all => all.map(text => text.split('\n')[0].trim()));
  const offered = ['×', 'Yes', 'No', 'Show the list'];
  assert.deepEqual(await visible(), offered);
  for (const [name, change] of [
    ['server timestamp', () => { reply.timestamp = 90; }],
    ['late message id', () => { reply.messageId = 'saved-1'; }],
    ['inert pane', () => { document.querySelector('main').setAttribute('inert', ''); }],
    ['active pane', () => { document.querySelector('main').removeAttribute('inert'); }],
  ]) {
    await page.evaluate(change);
    await page.evaluate(async () => { paintThread(); (await import('/cards/card-runtime.js')).hydrateCards(); await settle(); });
    assert.deepEqual(await visible(), offered, `${name} must not erase the question or suggestions`);
  }
  // A reply with a picture is patched in place instead of replaced. The live question
  // must survive that patch.
  await page.evaluate(async () => {
    const { setInnerHTMLPreservingVisuals } = await import('/utils.js');
    const row = document.querySelector('#pm-chat-thread .pm-msg');
    const markup = (await import('/cards/cards-interactive.js')).renderInteractiveCard('followups', 'open', JSON.stringify({ questions: [{ text: 'Second round?', choices: ['Yes', 'No'] }], items: ['Show the list'] }));
    const picture = '<img alt="Proof" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">';
    row.innerHTML = picture + markup;
    await settle();
    window.liveBox = row.querySelector('.pc-questions');
    setInnerHTMLPreservingVisuals(row, `${picture}${markup}<span></span>`);
    await settle();
  });
  assert.deepEqual(await visible(), offered, 'patching a reply with a picture must not erase the question or suggestions');
  assert.ok(await page.evaluate(() => liveBox.isConnected), 'the live question keeps its element');
  await page.evaluate(async () => { __pmChat.threads.open.push({ role: 'user', timestamp: 200, content: 'Something else' }); paintThread(); await settle(); });
  assert.equal((await page.locator('main').innerText()).trim(), 'Something else', 'a passed question leaves no stub');
  console.log('PASS: question and suggestions survive opening a chat and disappear cleanly after the next message.');

} finally { await browser.close(); }
