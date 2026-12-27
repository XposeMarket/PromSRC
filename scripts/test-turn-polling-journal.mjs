// While a turn runs, the open chat polls its stream route every few seconds. The
// checkpoint journal is the whole turn so far, so the route sends it only to a
// caller that lacks it. No live gateway or user data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-polling-'));
process.env.PROMETHEUS_DATA_DIR = home;
process.env.PROMETHEUS_WORKSPACE_DIR = home;
// tsx can hand a module over whole, as its default export, depending on the Node version.
const load = async (file) => { const loaded = await import(file); return loaded.default || loaded; };
const read = (file) => readPageSource(path.join(root, file));

try {
  const { summarizeMobileRuntime } = await load('../src/gateway/routes/chat/shared.ts');
  const { restoreCheckpointTimeline } = await load('../web-ui/src/features/chat/runtime/checkpoint-timeline.js');
  const { latestStreamSteer, continuationFrames } = await load('../web-ui/src/features/chat/runtime/chat-steer-events.js');

  const prose = (content) => ({ type: 'think', content, extra: { event: 'token_narration_boundary', source: 'agent_thought', visibility: 'user', reasoningKind: 'full_thought' } });
  const tool = (n) => ({ type: 'tool', content: 'Preparing workspace_read', extra: { event: 'tool_call', toolName: 'workspace_read', toolCallId: `call-${n}` } });
  const entries = Array.from({ length: 400 }, (_, n) => (n % 2 ? tool(n) : prose(`Step ${n}. ${'detail '.repeat(150)}`)));
  // The gateway hands the registry a new array of the same entries on every event.
  const runtime = { id: 'r1', kind: 'main_chat', sessionId: 's', status: 'running', startedAt: 1, checkpoint: { event: 'tool_call', processEntries: [...entries] } };
  const set = (list) => { runtime.checkpoint = { ...runtime.checkpoint, processEntries: [...list] }; };
  const checkpoint = (journal) => summarizeMobileRuntime(runtime, { journal }).checkpoint;
  const rev = () => checkpoint('0').journalRev;

  // Without the option nothing changes, so older clients keep the full journal.
  const full = summarizeMobileRuntime(runtime).checkpoint;
  assert.equal(full.processEntries.length, 400);
  assert.equal('journalOmitted' in full, false);
  assert.deepEqual(checkpoint(undefined), full);
  assert.deepEqual(checkpoint(''), full, 'an empty name is not a match');
  assert.deepEqual(checkpoint('stale'), full, 'an unknown name gets the full journal');

  // '0' never wants it; the current name already has it. The rest of the summary stays.
  for (const journal of ['0', full.journalRev]) {
    const slim = checkpoint(journal);
    assert.deepEqual(slim, { ...full, processEntries: [], journalOmitted: true });
  }

  // Every way the journal moves on gives it a new name.
  const seen = new Set([rev()]);
  const moved = (why) => { const next = rev(); assert.ok(!seen.has(next), why); seen.add(next); };
  set(entries);
  assert.ok(seen.has(rev()), 'a new array of the same entries is the same journal');
  entries.push(prose('Now the next file.')); set(entries); moved('appended entry');
  entries.at(-1).content += ' It'; moved('newest entry grew in place');
  entries.push(tool('last')); set(entries); moved('appended tool');
  entries.splice(0, 1); entries.push(tool('capped')); set(entries); moved('same length at the cap');
  set([]); moved('emptied');
  set(entries);

  // A replacement gateway counts from one again and must not match the old names.
  const source = ts.transpile(fs.readFileSync(path.join(root, 'src/gateway/routes/chat/shared.ts'), 'utf8').match(/const journalEpoch[\s\S]*?\n}\r?\n/)[0], { target: ts.ScriptTarget.ES2022 });
  const boot = (now) => vm.runInNewContext(`${source}; checkpointJournalRev`, { Date: { now: () => now }, String, WeakMap });
  assert.notEqual(boot(1000)(entries), boot(2000)(entries));

  // Poll the real route with the real desktop catch-up function.
  const route = fs.readFileSync(path.join(root, 'src/gateway/routes/chat/mobile.ts'), 'utf8');
  const start = route.indexOf("router.get('/api/mobile/chat/stream/:sessionId'");
  let serve;
  const stream = { streamId: 'stream', active: true, startedAt: 1, updatedAt: 1, nextSeq: 2, events: [{ seq: 1, type: 'tool_call', at: 1, data: {} }] };
  vm.runInNewContext(ts.transpile(route.slice(start, route.indexOf('\nrouter.', start + 1)), { target: ts.ScriptTarget.ES2022 }), {
    router: { get: (_path, _guard, handler) => { serve = handler; } },
    requireSafeSessionParam() {}, pruneMainChatStreams() {}, summarizeMobileRuntime,
    reconcileMainChatTurn: () => ({ active: true, recovered: false, runtime, stream }),
  });
  const polls = [];
  const get = (url) => {
    const { searchParams } = new URL(url, 'http://fixture');
    let body;
    const res = { status: () => res, json: (value) => { body = JSON.stringify(value); } };
    serve({ params: { sessionId: 's' }, query: Object.fromEntries(searchParams) }, res);
    polls.push({ bytes: body.length, journal: searchParams.get('journal') });
    return JSON.parse(body);
  };

  const chat = read('web-ui/src/pages/ChatPage.js');
  const at = chat.indexOf('async function catchUpMainChatStream(');
  let state;
  let localTurn = false;
  let cursor = 0;
  const freshState = () => { state = { liveTraceEntries: [] }; cursor = 0; };
  const context = {
    window: { activeChatSessionId: 's', _mainChatStreamActiveIdBySession: { s: 'stream' }, _sessionThinking: {} },
    document: { hidden: false }, Date, encodeURIComponent, latestStreamSteer, continuationFrames, restoreCheckpointTimeline,
    fetchJsonWithTimeout: async (url) => get(url),
    desktopSessionHasLocalSseTurn: () => localTurn,
    getSessionStreamState: () => state, resetSessionStreamState: () => state,
    getMainChatStreamLastSeq: () => cursor, resetMainChatStreamCursor: () => { cursor = 0; },
    readDesktopActiveChatRun: () => ({ streamId: 'stream', lastSeq: cursor }), rememberDesktopActiveChatRun: () => {},
    applyMainChatStreamFrame: (_sid, frame) => { cursor = Math.max(cursor, frame.seq); },
    getChatSessionById: () => ({ history: [] }), inferCurrentTurnProcessStartIndex: () => 0, getSessionLastMessageAt: () => 1,
    _isMainChatStreamCatchupSessionVisible: () => true, scheduleMainChatStreamCatchup() {}, scheduleDesktopMainChatRecovery() {},
    applyStreamStateToWindow() {}, syncActiveSessionRunState() {}, renderProgressPanel() {}, renderStreamingChatUpdate() {},
    clearLiveTurnStateForSession() {}, clearDesktopActiveChatRun() {}, console,
  };
  vm.runInNewContext(chat.slice(at, chat.indexOf('\n}', at) + 2), context);
  const poll = async (options) => { assert.ok(await context.catchUpMainChatStream('s', options)); return polls.at(-1); };
  const rows = () => state.liveTraceEntries.map((row) => row.activity?.callId || row.text);

  // A window that joined mid-turn: the journal once, then nothing until it moves on.
  freshState();
  const first = await poll({ recovery: true });
  assert.equal(first.journal, null, 'an empty view asks for the full journal');
  const restored = rows();
  assert.ok(restored.length >= 400 && restored.includes('call-capped'));
  const idle = await poll({ recovery: true });
  assert.ok(first.bytes > 200_000 && idle.bytes < 2_000, `${first.bytes} then ${idle.bytes} bytes`);
  assert.deepEqual(rows(), restored, 'a reply without the journal leaves the timeline alone');
  assert.ok((await poll({ recovery: true })).bytes < 2_000, 'and it stays quiet');
  entries.push(prose('A new finding.')); set(entries);
  assert.ok((await poll({ recovery: true })).bytes > 200_000);
  assert.equal(rows().at(-1), 'A new finding.');

  // A rebuilt view starts over, also when only its rows were cleared.
  freshState();
  assert.equal((await poll({ recovery: true })).journal, null);
  assert.equal(rows().at(-1), 'A new finding.');
  state.liveTraceEntries = [];
  state.streamingAIText = 'Partial';
  assert.equal((await poll({ recovery: true })).journal, null);

  // The window that sent the message, and plain catch-up, never merge the journal.
  assert.ok((await poll({})).bytes < 2_000);
  localTurn = true;
  entries.push(tool('local')); set(entries);
  assert.ok((await poll({ recovery: true })).bytes < 2_000);
  assert.ok(polls.slice(-2).every((entry) => entry.journal === '0'));

  // Phones read frames here and take the journal from the run status route.
  const mobileApi = read('web-ui/src/mobile/mobile-api.js');
  const fn = mobileApi.slice(mobileApi.indexOf('export async function loadMobileChatStreamReplay')).split('\n}')[0].replace('export ', '');
  const urls = [];
  const mobile = { assertSafeChatRequest() {}, mfetch: async (url) => { urls.push(url); return null; }, encodeURIComponent };
  vm.runInNewContext(`${fn}\n}`, mobile);
  await mobile.loadMobileChatStreamReplay('s', 7);
  await mobile.loadMobileChatStreamReplay('s');
  assert.deepEqual(urls, ['/api/mobile/chat/stream/s?after=7&journal=0', '/api/mobile/chat/stream/s?journal=0']);
  assert.doesNotMatch(read('web-ui/src/legacy-desktop-bootstrap.js'), /chat\/runs'/, 'the stale-spinner check needs ids only');

  console.log(`turn polling: ${first.bytes} bytes once, ${idle.bytes} after; journal names, restart, cleared views, local turns and phones passed`);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
