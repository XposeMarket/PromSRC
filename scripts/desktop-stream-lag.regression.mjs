import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

// --root lets the same observable tests demonstrate the failure on main.
const root = process.argv.includes('--root') ? process.argv[process.argv.indexOf('--root') + 1] : process.cwd();
const shared = fs.readFileSync(path.join(root, 'web-ui/src/tool-activity.js'), 'utf8');
const chat = readPageSource(path.join(root, 'web-ui/src/pages/ChatPage.js'));
function declaration(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}
const sandbox = vm.createContext({});
vm.runInContext(`var scanned = 0; const replace = String.prototype.replace;
String.prototype.replace = function(...args) { scanned += this.length; return replace.apply(this, args); };
${declaration(shared, 'compact')}`, sandbox);
const compact = (value, max) => { sandbox.value = value; sandbox.max = max; return vm.runInContext('compact(value, max)', sandbox); };
const oldCompact = (value, max) => { const s = String(value ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, Math.max(1, max - 3))}...` : s; };
for (const max of [1, 2, 3, 72, 120, 180]) {
  for (const value of ['', null, 0, 'hello', '\t  hello\nworld  ', 'x'.repeat(max), 'x'.repeat(max + 1), ' '.repeat(5000) + 'a b c', ('abc\r\n\t  中文🙂  ').repeat(500), 'x'.repeat(max - 1) + ' '.repeat(5000) + 'y']) {
    assert.equal(compact(value, max), oldCompact(value, max), `equivalent compact max=${max}`);
  }
}
sandbox.scanned = 0;
compact('large tool source\n'.repeat(100000), 120);
assert.ok(sandbox.scanned < 1024, `short label scanned ${sandbox.scanned} chars, not megabyte tail`);

const { applyToolActivityEvent, coalesceToolActivityEntries, toolActivitySummary } = await import(pathToFileURL(path.join(root, 'web-ui/src/tool-activity.js')).href);
for (const failed of [false, true]) {
  const entries = [];
  applyToolActivityEvent(entries, 'call', { callId: 'edit1', action: 'workspace_run', args: { command: 'npm test' } });
  applyToolActivityEvent(entries, 'progress', { callId: 'edit1', action: 'workspace_run', message: 'Testing now' });
  const running = coalesceToolActivityEntries(entries);
  for (const live of [false, true]) assert.equal(toolActivitySummary(running, { live, coalesced: true }), toolActivitySummary(entries, { live }));
  running[0].activity.progress = 'Changed progress';
  assert.match(toolActivitySummary(running, { live: true, coalesced: true }), /Changed progress/, 'no stale progress cache');
  applyToolActivityEvent(entries, 'result', { callId: 'edit1', action: 'workspace_run', args: { command: 'npm test' }, result: failed ? 'ERROR: failed' : 'passed', error: failed, durationMs: 100 });
  const presented = coalesceToolActivityEntries(entries);
  assert.equal(presented.length, 1, 'call/result pairing preserved');
  for (const live of [false, true]) assert.equal(toolActivitySummary(presented, { live, coalesced: true }), toolActivitySummary(entries, { live }));
  let replayReads = 0;
  presented[0].activity = new Proxy(presented[0].activity, { get(target, key) { if (key === 'updatedAt') replayReads++; return target[key]; } });
  toolActivitySummary(presented, { live: true, coalesced: true });
  assert.equal(replayReads, 0, 'presented summary must not reconstruct transport events');
}
const waiting = [];
applyToolActivityEvent(waiting, 'call', { callId: 'wait1', action: 'background_ops', args: { action: 'wait', wait_ms: 1 }, startedAt: Date.now() - 100 });
assert.equal(coalesceToolActivityEntries(waiting).at(-1).activity.kind, 'result', 'raw waits still expire');

let presentations = 0;
const ctx = vm.createContext({ visibleLiveTraceEntries: entries => { presentations++; return entries; }, renderLiveTraceEntry: e => `<b>${e.text}</b>` });
vm.runInContext(declaration(chat, 'renderLiveTraceList'), ctx);
const list = [{ text: 'result remains visible' }];
assert.equal(ctx.renderLiveTraceList(list, { presented: true }), '<div class="live-turn-trace"><b>result remains visible</b></div>');
assert.equal(presentations, 0, 'presented body does not replay coalescing');
ctx.renderLiveTraceList(list);
assert.equal(presentations, 1, 'raw callers still use visibility filtering');
console.log('PASS desktop stream-lag: label equivalence/bounded work, raw/presented summaries, progress/results/waits, trace reuse');

// Actual desktop scheduling entry: token bursts coalesce, reader gets a bounded
// low-rate update, and hidden/switched sessions never get stale DOM writes.
const pending = new Map(); const hooks = new Map(); let patches = 0; let notified = 0;
const view = { activeChatSessionId: 'a', chatMessagesUserScrolledUp: true };
const doc = { hidden: false };
const stream = vm.createContext({ window: view, document: doc, streamingChatFlushHooks: hooks,
  desktopStreamRenderScheduler: { schedule(key, fn, options) { pending.set(key, { fn, options }); } },
  isSessionVisibleInChatSurface: sid => sid === view.activeChatSessionId,
  patchStreamingChatBubble: () => { patches++; return true; },
  redrawSideChatStreamPane: () => false, renderChatMessages: () => { throw new Error('unexpected fallback'); },
});
vm.runInContext(declaration(chat, 'renderStreamingChatUpdate'), stream);
for (let i = 0; i < 20; i++) stream.renderStreamingChatUpdate('a', () => notified++);
assert.equal(pending.size, 1, 'token burst has one pending paint');
assert.equal(pending.get('desktop-bubble:a').options.minimumDelay, 250, 'reader paints bounded to 4Hz');
pending.get('desktop-bubble:a').fn();
assert.equal(patches, 1); assert.equal(notified, 20, 'first-visible hooks preserved');
view.chatMessagesUserScrolledUp = false; stream.renderStreamingChatUpdate('a');
assert.equal(pending.get('desktop-bubble:a').options.minimumDelay, 0, 'tail reader uses adaptive cadence');
doc.hidden = true; pending.get('desktop-bubble:a').fn(); assert.equal(patches, 1, 'hidden callback does not paint');
doc.hidden = false; stream.renderStreamingChatUpdate('a'); view.activeChatSessionId = 'b'; pending.get('desktop-bubble:a').fn();
assert.equal(patches, 1, 'switched chat never gets stale callback');
console.log('PASS desktop stream scheduling: burst coalescing, input/read-up budget, hooks, hidden/switch guards');

// 4x tail (follow-up to 2dc5035cf): adaptive paints yield to typing (opt-in, capped),
// structural flushes never wait, and the sidebar re-sorts immediately only at turn boundaries.
const { createAdaptiveStreamScheduler } = await import(pathToFileURL(path.join(root, 'web-ui/src/features/chat/timeline/adaptive-stream-scheduler.js')).href);
function fakeScheduler(extra = {}) {
  let t = 0; let seq = 0; const timers = new Map();
  const clock = {
    now: () => t,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advance(to) {
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) if (timer.at <= to && (!next || timer.at < next.timer.at)) next = { id, timer };
        if (!next) break;
        timers.delete(next.id); t = next.timer.at; next.timer.fn();
      }
      t = to;
    },
  };
  const documentRef = { visibilityState: 'visible', hidden: false, addEventListener() {}, removeEventListener() {} };
  const scheduler = createAdaptiveStreamScheduler({ floorMs: 33, ceilingMs: 240, documentRef, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, requestFrame: (cb) => clock.setTimer(() => cb(t), 16), ...extra });
  return { clock, scheduler };
}
{
  const { clock, scheduler } = fakeScheduler({ inputIdleMs: 150, maxInputDeferMs: 400 });
  let paints = 0;
  scheduler.noteInput(0); scheduler.schedule('k', () => { paints += 1; });
  clock.advance(140); assert.equal(paints, 0, 'paint waits while the user is typing');
  clock.advance(160); assert.equal(paints, 1, 'paint lands once input has been idle 150ms');
}
{
  const { clock, scheduler } = fakeScheduler({ inputIdleMs: 150, maxInputDeferMs: 400 });
  let paintedAt = null;
  for (let at = 0; at <= 1000 && paintedAt == null; at += 40) {
    clock.advance(at); scheduler.noteInput(at);
    if (at === 0) scheduler.schedule('k', () => { paintedAt = clock.now(); });
  }
  assert.ok(paintedAt != null && paintedAt <= 400, `continuous typing never starves the stream past 400ms (painted at ${paintedAt})`);
}
{
  const { scheduler } = fakeScheduler({ inputIdleMs: 150, maxInputDeferMs: 400 });
  let paints = 0;
  scheduler.noteInput(0); scheduler.flush('k', () => { paints += 1; });
  assert.equal(paints, 1, 'structural flush paints immediately even mid-typing');
}
{
  const { clock, scheduler } = fakeScheduler();
  let paints = 0;
  scheduler.noteInput(0); scheduler.schedule('k', () => { paints += 1; });
  clock.advance(1); assert.equal(paints, 1, 'schedulers without the option keep their cadence (mobile, process log)');
}
assert.match(chat, /desktopStreamRenderScheduler = createAdaptiveStreamScheduler\(\{[^}]*inputIdleMs: \d+, maxInputDeferMs: \d+/, 'desktop chat opts into input yield');
assert.match(chat, /scheduleMainChatStreamSessionBookkeeping\(sessionBoundary\)/, 'sidebar bookkeeping is immediate only at turn boundaries');
console.log('PASS desktop stream input yield: typing defers paints (capped 400ms), flush is immediate, opt-out unchanged, boundary-only sidebar bookkeeping');
{
  const seen = [];
  const documentRef = { visibilityState: 'visible', hidden: false, addEventListener(type) { seen.push(type); }, removeEventListener() {} };
  createAdaptiveStreamScheduler({ documentRef, inputIdleMs: 150, maxInputDeferMs: 400 });
  assert.ok(seen.includes('wheel'), 'opt-in scheduler also yields to wheel scrolling');
  seen.length = 0;
  createAdaptiveStreamScheduler({ documentRef });
  assert.ok(!seen.includes('wheel'), 'default schedulers (mobile, process log) add no wheel listener');
  console.log('PASS desktop stream input yield: wheel scrolling is opt-in only');
}
