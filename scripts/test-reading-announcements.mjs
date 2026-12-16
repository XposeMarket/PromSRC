import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (file) => fs.readFileSync(file, 'utf8');
const between = (text, start, end) => {
  const i = text.indexOf(start);
  assert(i >= 0, `missing ${start}`);
  const j = text.indexOf(end, i + start.length);
  assert(j > i, `missing end ${end}`);
  return text.slice(i, j);
};

// Static shells: one polite reply region and one stable alert region, outside every app root.
for (const file of ['index', 'mobile']) {
  const html = read(`web-ui/${file}.html`);
  assert(!html.includes('id="mobile-root" aria-live='));
  assert.equal((html.match(/id="chat-reply-status"/g) || []).length, 1);
  assert.equal((html.match(/id="chat-alert-status" role="alert"/g) || []).length, 1, `${file}: one stable alert region`);
}

// A fake page: regions, a chat log whose visibility we control, frames we flush by hand.
function makePage() {
  const regions = { 'chat-reply-status': { textContent: '' }, 'chat-alert-status': { textContent: '' } };
  const writes = { 'chat-reply-status': [], 'chat-alert-status': [] };
  for (const [id, el] of Object.entries(regions)) {
    let value = '';
    Object.defineProperty(el, 'textContent', { get: () => value, set: (v) => { value = v; if (v) writes[id].push(v); } });
  }
  const frames = [];
  const chatMessages = { shown: true, getClientRects() { return this.shown ? [{}] : []; } };
  const document = {
    hidden: false,
    getElementById: (id) => regions[id] || (id === 'chat-messages' ? chatMessages : null),
    querySelector: () => null,
  };
  const intervals = new Map(); let nextTimer = 1;
  const ctx = {
    document, requestAnimationFrame: (fn) => frames.push(fn), currentMode: 'chat',
    setInterval: (fn) => { const id = nextTimer++; intervals.set(id, fn); return id; },
    clearInterval: (id) => { intervals.delete(id); },
  };
  ctx.window = ctx;
  const flush = () => { while (frames.length) frames.shift()(); };
  // One frame boundary only: run what is queued now, not what those callbacks queue.
  const step = () => { const now = frames.splice(0); now.forEach((fn) => fn()); };
  const tick = () => { [...intervals.values()].forEach((fn) => fn()); };
  return { ctx, regions, writes, flush, step, tick, intervals, chatMessages };
}
const registry = read('web-ui/src/theme-registry.js');
const announcer = between(registry, ';(function replyAnnouncements()', '// Paint the saved theme');

// 1. Reply ready: once per turn, suppressed when the route goes away before the frame.
{
  const { ctx, writes, flush } = makePage();
  vm.runInNewContext(announcer, ctx);
  let visible = true; const a = {}, b = {};
  ctx.announceChatReply(a, () => visible); ctx.announceChatReply(a, () => visible); flush();
  assert.deepEqual(writes['chat-reply-status'], ['Reply ready.']);
  ctx.announceChatReply(b, () => visible); visible = false; flush();
  assert.equal(writes['chat-reply-status'].length, 1);
  ctx.document.hidden = true; visible = true; ctx.announceChatReply({}, () => visible); flush();
  assert.equal(writes['chat-reply-status'].length, 1);
}

// 2. Desktop: the exact commit callback stays silent while Tasks (or any page) covers the chat.
{
  const chatPage = read('web-ui/src/pages/ChatPage.js');
  const routeFn = between(chatPage, 'function isDesktopChatRouteVisible()', '\nwindow.isDesktopChatRouteVisible');
  const callback = read('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js')
    .match(/window\.announceChatReply\?\.\(commitFinalAssistantTurn, (\(\) => [^\n]+)\);/)?.[1];
  assert(callback, 'desktop commit callback found');
  for (const [mode, shown, expected] of [['bgtasks', true, 0], ['chat', false, 0], ['chat', true, 1]]) {
    const { ctx, writes, flush, chatMessages } = makePage();
    vm.runInNewContext(announcer, ctx);
    ctx.currentMode = mode; chatMessages.shown = shown; ctx.activeChatSessionId = 's1';
    vm.runInNewContext(`${routeFn}\nwindow.isDesktopChatRouteVisible = isDesktopChatRouteVisible;
      const thisSessionId = 's1'; const isSessionVisibleInChatSurface = (id) => id === window.activeChatSessionId;
      window.announceChatReply({}, ${callback});`, ctx);
    flush();
    assert.equal(writes['chat-reply-status'].length, expected, `mode=${mode} shown=${shown}`);
  }
}

// 3. Pending approvals/questions: one alert per id across redraws and reconnects; an id first
//    seen while hidden is announced once it becomes visible; distinct ids each announce once.
{
  const { ctx, writes, flush } = makePage();
  vm.runInNewContext(announcer, ctx);
  let visible = false;
  ctx.announcePendingAction('approval:a1', 'Approval needed.', () => visible); flush();
  assert.equal(writes['chat-alert-status'].length, 0, 'hidden pending id stays quiet');
  visible = true;
  for (let redraw = 0; redraw < 3; redraw++) { ctx.announcePendingAction('approval:a1', 'Approval needed.', () => visible); }
  flush();
  ctx.announcePendingAction('approval:a1', 'Approval needed.', () => visible); flush(); // reconnect replay
  ctx.announcePendingAction('question:q1', 'Question waiting for your answer.', () => visible); flush();
  ctx.announcePendingAction('question:q1', 'Question waiting for your answer.', () => visible); flush();
  assert.deepEqual(writes['chat-alert-status'], ['Approval needed.', 'Question waiting for your answer.']);
}

// 3b. Desk round 2: consume an id only when the alert is written. Both frame orders.
{
  // Order A: eligible after paint, hidden before the write -> no stale alert; revealed -> exactly one.
  const { ctx, writes, step, flush, tick, intervals } = makePage();
  vm.runInNewContext(announcer, ctx);
  let visible = true;
  ctx.announcePendingAction('question:qa', 'Question waiting for your answer.', () => visible);
  step(); // eligibility frame: visible, region cleared
  visible = false;
  step(); // write frame: no longer visible
  assert.equal(writes['chat-alert-status'].length, 0, 'no alert when visibility drops before the write');
  assert.equal(intervals.size, 1, 'undelivered id keeps a bounded retry alive');
  visible = true; tick(); flush();
  assert.deepEqual(writes['chat-alert-status'], ['Question waiting for your answer.'], 'revealed later -> announced once with no redraw');
  assert.equal(intervals.size, 0, 'retry stops once delivered');
  for (let replay = 0; replay < 2; replay++) { ctx.announcePendingAction('question:qa', 'Question waiting for your answer.', () => visible); tick(); flush(); }
  assert.equal(writes['chat-alert-status'].length, 1, 'replays after delivery stay quiet');
}
{
  // Order B: hidden at eligibility, visible by the next pass -> exactly one; quiet() also defers.
  const { ctx, writes, flush, tick } = makePage();
  vm.runInNewContext(announcer, ctx);
  let visible = false;
  ctx.announcePendingAction('approval:b1', 'Approval needed.', () => visible); flush();
  ctx.document.hidden = true; visible = true; tick(); flush();
  assert.equal(writes['chat-alert-status'].length, 0, 'background tab stays quiet');
  ctx.document.hidden = false; tick(); flush();
  assert.deepEqual(writes['chat-alert-status'], ['Approval needed.']);
  ctx.announcePendingAction('approval:b1', 'Approval needed.', () => visible); tick(); flush();
  assert.equal(writes['chat-alert-status'].length, 1);
}
{
  // Bounded: at most 32 undelivered ids are kept.
  const { ctx, writes, flush, tick } = makePage();
  vm.runInNewContext(announcer, ctx);
  let visible = false;
  for (let i = 0; i < 40; i++) ctx.announcePendingAction(`question:x${i}`, `Q${i}`, () => visible);
  flush(); visible = true; tick(); flush();
  assert.equal(writes['chat-alert-status'].length, 32, 'oldest undelivered ids are dropped past the cap');
  assert(!writes['chat-alert-status'].includes('Q0') && writes['chat-alert-status'].includes('Q39'));
}

// 3c. Steward repro on the real phone painter: a question painted while its host is hidden, then
//     revealed and replayed twice (unchanged markup takes the no-rebuild early return) -> one alert.
{
  const { ctx, writes, flush } = makePage();
  vm.runInNewContext(announcer, ctx);
  const painter = between(read('web-ui/src/mobile/mobile-pages.js'), 'function _paintMobileQuestionComposerPopover', '\nfunction _syncMobileQuestionComposerPopover');
  let shown = false; let rebuilds = 0; const attrs = new Map();
  const host = {
    hidden: true, __pmQuestionMarkup: '', firstElementChild: null,
    set innerHTML(v) { rebuilds++; this.firstElementChild = v ? {} : null; },
    getAttribute: (k) => attrs.get(k) ?? null, setAttribute: (k, v) => attrs.set(k, String(v)),
    getClientRects: () => (shown ? [{}] : []), closest: () => null,
  };
  Object.assign(ctx, {
    _renderMobileQuestionCard: (q) => `<card ${q.id}>`, _mobileQuestionMaxIndex: () => 0,
    _restoreMobileQuestionDraftState: () => {},
  });
  vm.runInNewContext(`${painter}\nwindow.paint = _paintMobileQuestionComposerPopover;`, ctx);
  const question = { id: 'real-q', status: 'pending' };
  ctx.paint(host, null, question, 0, {}, 's1'); flush();
  assert.equal(writes['chat-alert-status'].length, 0, 'hidden parent: no cue yet');
  shown = true;
  ctx.paint(host, null, question, 0, {}, 's1'); flush();
  ctx.paint(host, null, question, 0, {}, 's1'); flush();
  assert.equal(rebuilds, 1, 'unchanged redraws never rebuild the card');
  assert.deepEqual(writes['chat-alert-status'], ['Question waiting for your answer.'], 'revealed + replayed -> exactly one cue');
}

// 4. Every surface routes pending items through that region, never through a rebuilt live node.
{
  const mobilePages = read('web-ui/src/mobile/mobile-pages.js');
  const phone = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
  const chatPage = read('web-ui/src/pages/ChatPage.js');
  assert(!/pm-chat-approval-title"[^>]*role="alert"/.test(mobilePages), 'no alert inside redrawn approval markup');
  assert(!mobilePages.includes('pm-global-approval-sheet" role="dialog" aria-live'), 'approval sheet is not a live region');
  assert.match(between(mobilePages, 'function _renderMobileApprovalSheet()', 'let host ='), /_announceMobilePendingApprovals\(allPending\)/);
  assert.doesNotMatch(phone.match(/<div class="pm-mobile-question-popover"[^>]+>/)?.[0] || '', /aria-live/);
  assert.doesNotMatch(read('web-ui/index.html').match(/<div id="chat-question-popover"[^>]+>/)?.[0] || '', /aria-live/);
  assert.match(between(mobilePages, 'function _paintMobileQuestionComposerPopover', '\n}'), /announcePendingAction\?\.\(`question:\$\{qid\}`/);
  assert.match(between(chatPage, 'function syncDesktopQuestionComposerPopover', '\n}'), /announcePendingAction\?\.\(`question:\$\{qid\}`/);
  for (const fn of ['function upsertInlineApprovalMessage', 'function upsertStreamingApproval']) {
    assert.match(between(chatPage, fn, '\n}'), /renderChatMessages\(\);\n\s+announceDesktopPendingApprovals\(\);/, `${fn} announces after paint`);
  }
  // Desktop pending card carries its own scoped cue inside the quiet log.
  assert.match(chatPage, /chat-approval-card-pending' : 'chat-approval-card-resolved'\}" data-approval-id="\$\{escHtml\(approval\.id\)\}"\$\{pending \? ` role="group" aria-label="Approval needed: /);
  for (const [file, start, reveal] of [['pages/ChatPage.js', 'function syncDesktopQuestionComposerPopover', "host.style.display = 'block'"], ['mobile/mobile-pages.js', 'function _paintMobileQuestionComposerPopover', 'host.hidden = false']]) {
    const body = read('web-ui/src/' + file).split(start)[1].split('\n}')[0];
    assert(body.indexOf(reveal) >= 0 && body.indexOf(reveal) < body.indexOf('host.innerHTML = markup'), file + ' exposes question before filling it');
  }
}

// 5. Launcherless phone composer (Voice Room transcript): a pending question unlocks the inert
//    composer so the answer is reachable, and it locks again once the question clears.
{
  const phone = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
  const bridge = between(phone, '  let questionUnlockedComposer = false;', '  let connectionStatusHideTimer');
  const run = (modeLauncher, composerModeOpen) => {
    const attrs = new Map([['inert', ''], ['aria-hidden', 'true']]);
    const classes = new Set();
    const form = {
      get inert() { return attrs.has('inert'); },
      removeAttribute: (k) => attrs.delete(k), setAttribute: (k, v) => attrs.set(k, v),
      classList: { contains: (c) => classes.has(c) },
    };
    const calls = [];
    const ctx = { window: {}, form, modeLauncher, composerModeOpen, setChatComposerMode: (...a) => calls.push(a) };
    vm.runInNewContext(`${bridge}\nwindow.relock = relockQuestionComposer;`, ctx);
    return { ctx, attrs, classes, calls };
  };
  const voice = run(null, true);
  voice.ctx.window.__pmMobileOpenChatComposer({ reason: 'question-focus' });
  assert.equal(voice.attrs.has('inert'), false, 'question unlocks a launcherless composer');
  assert.equal(voice.attrs.get('aria-hidden'), 'false');
  voice.classes.add('has-pending-question'); voice.ctx.window.relock();
  assert.equal(voice.attrs.has('inert'), false, 'stays open while the question is pending');
  voice.classes.delete('has-pending-question'); voice.ctx.window.relock();
  assert.equal(voice.attrs.has('inert'), true, 'locks again after the question clears');
  const other = run(null, true);
  other.ctx.window.__pmMobileOpenChatComposer({ reason: 'external' });
  assert.equal(other.attrs.has('inert'), true, 'only a question unlocks it');
  const launcher = run({}, false);
  launcher.ctx.window.__pmMobileOpenChatComposer({ reason: 'question-focus' });
  assert.equal(launcher.calls.length, 1, 'launcher composers still open through setChatComposerMode');
}

console.log('PASS reply once and route-scoped, one alert per pending id across redraw/reconnect, consumed only on delivery (both frame orders, reveal + replay), desktop pending cue, launcherless question path');
