// Regression: OpenAI Dots (one ongoing chat per dot). Fake chatgpt.com backend,
// fixture sign-in, isolated data dir. Never contacts OpenAI or reads a real token.
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-dots-'));
process.env.PROMETHEUS_DATA_DIR = path.join(root, 'data');
process.env.PROMETHEUS_APP_DATA_DIR = path.join(root, 'data');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.env.PROMETHEUS_DISABLE_DOTS_POLL = '1';
fs.mkdirSync(process.env.PROMETHEUS_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

const ROOM = '6ac838f1ad10819ba014c9bfa9e2a0d5';
const DOT_AUTHOR = 'calpico-member-35613763';
let seq = 0;
const room: any[] = [];
const rooms = new Map<string, any[]>([[ROOM, room]]);
const sends: any[] = [];
const pendingReplies: Promise<void>[] = [];
const repliesArrived = () => Promise.all(pendingReplies.splice(0));
process.exitCode = 1; // A stranded promise cannot pass by letting the process fall idle.
/** Fault switches for the fake backend. */
const flags = { dropPostAnswer: false, getStatus: 0, postStatus: 0, rejectOnce: 0, edgeBlock: false, htmlRejectStatus: 0, htmlRejectCount: 0 };
let directoryReads = 0;
let directoryResponse: object | undefined;
let forcedRefreshes = 0;
/** The forced refresh fails like a dropped connection would. */
let refreshFails = false;
/** Fake message times sit in the recent past of the real clock, as real ones do. */
const T0 = Date.now() - 6 * 60 * 60_000;
function msg(author: string, text: string, extra: any = {}) {
  seq += 1;
  return { id: `${ROOM}~CalpicoMessage~Sentinel_${String(seq).padStart(4, '0')}`, created_at: new Date(T0 + seq * 1000).toISOString(), role: 'user', account_user_id: author, content: { text, attachments: [] }, deleted_at: null, ...extra };
}
room.push(msg(DOT_AUTHOR, 'Update: #894 is green.', { message_metadata: { turn_trigger: 'parent_notification' } }));
room.push(msg('user-raul', 'thanks'));

(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = new URL(url);
  assert.equal(u.origin, 'https://chatgpt.com');
  assert.match(String(init.headers?.authorization || init.headers?.Authorization || ''), /Bearer fixture-token/);
  const json = (body: any, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  if (flags.getStatus && (init.method || 'GET') === 'GET') return json({ detail: 'fault' }, flags.getStatus);
  // ChatGPT rejects a token before its stated expiry, once.
  if (flags.rejectOnce > 0 && (init.method || 'GET') === 'GET') { flags.rejectOnce -= 1; return json({ detail: 'token expired' }, 401); }
  // A rejection that happens to come back as an HTML page, with no Cloudflare challenge in it.
  if (flags.htmlRejectCount > 0 && (init.method || 'GET') === 'GET') { flags.htmlRejectCount -= 1; return { ok: false, status: flags.htmlRejectStatus, headers: { get: (name: string) => (name === 'content-type' ? 'text/html' : null) }, text: async () => '<html><body>Unauthorized</body></html>' }; }
  // Cloudflare's bot check: 403 with an HTML page.
  if (flags.edgeBlock) return { ok: false, status: 403, headers: { get: (name: string) => (name === 'content-type' ? 'text/html; charset=UTF-8' : name === 'cf-mitigated' ? 'challenge' : null) }, text: async () => '<!DOCTYPE html><html><title>Just a moment...</title></html>' };
  if (u.pathname === '/backend-api/tbo') {
    directoryReads += 1;
    if (directoryResponse) return json(directoryResponse);
    return json({ items: [{ id: 'dot-1', display_name: 'tbo', messaging_room_id: ROOM, is_primary: true, status: 'active' }, { id: 'gone', display_name: 'old', messaging_room_id: 'abcdefgh1234', status: 'deleted' }] });
  }
  const history = rooms.get(u.pathname.match(/^\/backend-api\/messaging\/rooms\/([^/]+)\/messages$/)?.[1] || '');
  if (history && (init.method || 'GET') === 'GET') {
    const limit = Number(u.searchParams.get('limit') || 30);
    if (limit > 32) return json({ detail: [{ type: 'less_than_equal', ctx: { le: 32 } }] }, 422);
    if (paging) {
      const cursor = u.searchParams.get('cursor');
      if (cursor) cursorCalls += 1;
      if (cursor && paging === 'fail') return json({}, 429);
      const end = cursor ? Number(cursor.slice(1)) : history.length;
      const start = Math.max(0, end - limit);
      return json({ items: history.slice(start, end), next_cursor: start ? `p${start}` : null });
    }
    return json({ items: history.slice(-limit), next_cursor: null });
  }
  if (u.pathname === `/backend-api/messaging/rooms/${ROOM}/messages` && init.method === 'POST') {
    if (flags.postStatus) return json({ detail: 'refused' }, flags.postStatus);
    const body = JSON.parse(init.body);
    sends.push(body);
    assert.equal(body.request_id, body.idempotency_token);
    const mine = msg('user-raul', body.content.text, { request_id: body.request_id });
    room.push(mine);
    // The dot answers in two messages a moment later.
    for (const [delay, text] of [[30, 'On it.'], [60, 'Done: PR #899 rebased.']] as const) {
      pendingReplies.push(new Promise<void>((resolve) => setTimeout(() => {
        room.push(msg(DOT_AUTHOR, text, { message_metadata: { turn_trigger: 'chatgpt_messaging' } }));
        resolve();
      }, delay)));
    }
    // The message was accepted, but the answer never reaches Prometheus.
    if (flags.dropPostAnswer) { flags.dropPostAnswer = false; throw new Error('socket hang up'); }
    return json({ message: mine });
  }
  return json({ detail: 'not found' }, 404);
};

let paging: '' | 'ok' | 'fail' = '';
let cursorCalls = 0;
(async () => {
  const api = require('./dots-api') as typeof import('./dots-api');
  const sync = require('./dots-sync') as typeof import('./dots-sync');
  const store = require('../external-agents/store') as typeof import('../external-agents/store');
  const registry = require('../external-agents/registry') as typeof import('../external-agents/registry');
  const runner = require('../external-agents/turn-runner') as typeof import('../external-agents/turn-runner');
  const session = require('../session') as typeof import('../session');
  const { OpenAIDotsAdapter, DOT_PENDING_TEXT, DOT_ALREADY_TEXT, DOT_UNCHECKED_TEXT } = require('../external-agents/adapters/openai-dots') as typeof import('../external-agents/adapters/openai-dots');

  // Parsing.
  assert.throws(() => api.parseDot({ id: 'x', messaging_room_id: 'bad room!' }), /Unexpected Dot directory format/);
  const parsed = api.parseDotMessage({ id: 'm', created_at: '2026-11-18T03:12:34Z', account_user_id: 'calpico-member-1', content: { text: '', attachments: [{}] } });
  assert.equal(parsed?.fromDot, true);
  assert.match(parsed?.text || '', /1 attachment, open ChatGPT to view/);
  assert.equal(api.parseDotMessage({ id: 'm', deleted_at: 'x', content: { text: 'hi' } }), null);

  // Signed out: detect is false, verify says sign in. Sync is a no-op while off.
  const adapter = new OpenAIDotsAdapter({ pollMs: 20, quietMs: 120, replyWaitMs: 3_000 });
  assert.equal((await adapter.detect()).found, false);
  assert.equal((await adapter.verify()).status, 'signed_out');
  assert.deepEqual(await sync.syncAllDots(true), { dots: 0, added: 0, sessions: [] });

  const fixtureAuth = async ({ force }: { force: boolean }) => {
    if (force) { forcedRefreshes += 1; if (refreshFails) throw new Error('fetch failed'); }
    return { accessToken: 'fixture-token', accountId: 'acct-fixture' };
  };
  api.setDotsAuthForTests(fixtureAuth);
  registry.setExternalAgentAdapterForTests(adapter, 'openai-dots');
  directoryResponse = { items: [{}] };
  assert.equal((await adapter.verify()).status, 'error', 'malformed directory row');
  directoryResponse = undefined;
  const readsBeforeRetry = directoryReads;
  assert.deepEqual((await sync.getDots()).map(dot => dot.id), ['dot-1']);
  assert.equal(directoryReads, readsBeforeRetry + 1, 'a non-forced read retries after a malformed row');
  directoryResponse = { items: ['archived', 'deleted'].map(status => ({ id: status, messaging_room_id: ROOM, status })) };
  assert.deepEqual(await sync.getDots(true), [], 'valid excluded records make an empty directory');
  directoryResponse = { items: [] };
  assert.equal((await adapter.verify()).status, 'unsupported', 'valid empty directory');
  directoryResponse = { detail: 'unexpected response' };
  assert.equal((await adapter.verify()).status, 'error', 'malformed directory must be retried');
  directoryResponse = undefined;
  const snap = await registry.enableExternalAgent('openai-dots');
  assert.equal(snap?.status, 'ready');
  assert.equal(snap?.kind, 'contact');
  assert.match(snap?.statusText || '', /tbo/);

  // First sync: one chat per dot (deleted dots skipped), history imported, left read.
  const first = await sync.syncAllDots(true);
  const sid = sync.dotSessionId(ROOM);
  assert.deepEqual(first, { dots: 1, added: 2, sessions: [sid] });
  let s = session.getSession(sid);
  assert.equal(s.title, 'Tbo');
  assert.equal(sync.dotTitle('dot'), 'Dot');
  assert.equal(sync.dotTitle('Your dot'), 'Dot');
  assert.equal(sync.dotTitle(''), 'Dot');
  assert.equal(s.history.length, 2);
  assert.equal(s.history[0].role, 'assistant');
  assert.equal((s.history[0] as any).dotInitiated, true);
  assert.equal(s.history[1].role, 'user');
  assert.equal(session.getSessionExternalAgent(sid)?.agentId, 'openai-dots');
  assert.equal(session.getSessionExternalAgent(sid)?.upstreamSessionId, ROOM);

  // Nothing new: nothing added. Older history showing up in a wider page is never appended out of order.
  assert.equal((await sync.syncAllDots(true)).added, 0);
  room.unshift({ ...msg(DOT_AUTHOR, 'ancient history'), created_at: '2026-11-01T00:00:00.000Z' });
  assert.equal((await sync.syncAllDots(true)).added, 0);
  // The dot posts on its own: mirrored once.
  room.push(msg(DOT_AUTHOR, 'Heads up: Topstep email.', { message_metadata: { turn_trigger: 'parent_notification' } }));
  assert.equal((await sync.syncAllDots(true)).added, 1);
  assert.equal(session.getSession(sid).history.length, 3);

  // A dot can't be picked for a NEW chat.
  const refused = runner.bindExternalAgentForRequest('web_new_chat_fixture', { id: 'openai-dots' });
  assert.equal(refused.ok, false);
  assert.equal((refused as any).code, 'agent_unavailable');

  // After a turn the room stays busy until its seen/landed bookkeeping is on disk; wait for that
  // before syncing so the no-duplicate checks below test the bookkeeping, not a busy skip.
  const acked = async () => { await sync.flushDotsState(); await new Promise((r) => setImmediate(r)); };

  // A turn: sends once as the user, collects BOTH reply messages, no duplicates on the next sync.
  const sse: Array<[string, any]> = [];
  const out = await runner.runExternalAgentTurn({ sessionId: sid, message: 'rebase 899 pls', sendSSE: (e, d) => { sse.push([e, d]); } }, session.getSessionExternalAgent(sid)!);
  assert.equal(out.externalAgent.status, 'completed');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].content.text, 'rebase 899 pls');
  assert.equal(out.text, 'On it.\n\nDone: PR #899 rebased.');
  assert.ok(sse.some(([e, d]) => e === 'token' && /Done/.test(d.text)));
  s = session.getSession(sid);
  assert.equal(s.history.length, 5);
  assert.equal(s.history[3].content, 'rebase 899 pls');
  await acked();
  assert.equal((await sync.syncAllDots(true)).added, 0);
  assert.equal(session.getSession(sid).history.length, 5);

  // No reply within the wait: honest pending text, the late reply arrives via sync.
  const quiet = new OpenAIDotsAdapter({ pollMs: 5, quietMs: 50, replyWaitMs: 1 });
  registry.setExternalAgentAdapterForTests(quiet, 'openai-dots');
  const statePath = path.join(require('../../config/config').getConfig().getConfigDir(), 'dots', 'state.json');
  const rename = fs.promises.rename;
  let release!: () => void, reached!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const ackBlocked = new Promise<void>((resolve) => { reached = resolve; });
  const watchdog = setTimeout(() => { throw new Error('ping acknowledgement did not reach disk'); }, 15_000);
  fs.promises.rename = async (from, to) => {
    if (to === statePath && sends.at(-1)?.content.text === 'ping') { reached(); await hold; }
    return rename(from, to);
  };
  try {
    const late = await runner.runExternalAgentTurn({ sessionId: sid, message: 'ping', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
    assert.equal(late.text, DOT_PENDING_TEXT);
    await Promise.all([ackBlocked, repliesArrived()]);
    assert.equal((await sync.syncAllDots(true)).added, 0, 'poll waits out an unsaved acknowledgement');
  } finally {
    clearTimeout(watchdog);
    fs.promises.rename = rename;
    release();
  }
  await acked();
  assert.equal((await sync.syncAllDots(true)).added, 2);
  assert.equal((await sync.syncAllDots(true)).added, 0, 'late replies appear exactly once');

  // A dot post that arrived before a turn is still mirrored afterwards (matched by id, not by time).
  registry.setExternalAgentAdapterForTests(adapter, 'openai-dots');
  room.push(msg(DOT_AUTHOR, 'FYI: build finished.', { message_metadata: { turn_trigger: 'parent_notification' } }));
  await runner.runExternalAgentTurn({ sessionId: sid, message: 'ok thanks', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  await acked();
  assert.equal((await sync.syncAllDots(true)).added, 1, 'the earlier dot post is not skipped');
  assert.ok(session.getSession(sid).history.some((m: any) => m.content === 'FYI: build finished.'));

  // A dot is someone else's agent: a dot chat filed in a project still sends only the user's words.
  const projects = require('../projects/project-store') as typeof import('../projects/project-store');
  const dotProject = projects.createProject('Dot project');
  projects.updateProject(dotProject.id, { instructions: 'Always use pnpm.' } as any);
  projects.attachSessionToProject(dotProject.id, sid);
  assert.ok(projects.buildHarnessProjectContext(sid), 'the project has context a harness chat would get');
  await runner.runExternalAgentTurn({ sessionId: sid, message: 'plain words', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  assert.match(JSON.stringify(sends[sends.length - 1]), /plain words/);
  assert.doesNotMatch(JSON.stringify(sends[sends.length - 1]), /Project context from Prometheus|pnpm/);
  // The previous turn has returned but its asynchronous acknowledgement is still pending.
  // Start the next turn immediately and poll while it streams the second reply.
  const beforeOverlap = session.getSession(sid).history.length;
  let poll: ReturnType<typeof sync.syncAllDots> | undefined;
  const next = await runner.runExternalAgentTurn({ sessionId: sid, message: 'next message', sendSSE: (event, data) => {
    if (event === 'token' && /Done:/.test(data.text)) poll = sync.syncAllDots(true);
  } }, session.getSessionExternalAgent(sid)!);
  assert.equal(next.text, 'On it.\n\nDone: PR #899 rebased.');
  assert.ok(poll, 'the next reply triggered a poll');
  const overlap = await poll;
  const appended = session.getSession(sid).history.length - beforeOverlap;
  console.log(`dots overlap: poll added ${overlap.added}, chat appended ${appended}`);
  assert.equal(overlap.added, 0, 'an earlier acknowledgement cannot release the next turn');
  assert.equal(appended, 2, 'one user message and one combined reply');
  await acked();
  assert.equal((await sync.syncAllDots(true)).added, 0, 'the final acknowledgement suppresses replay');

  // A send whose answer was lost is not posted twice when the same message is sent again.
  flags.dropPostAnswer = true;
  const dropped = await runner.runExternalAgentTurn({ sessionId: sid, message: 'dup check', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  assert.equal(dropped.externalAgent.status, 'failed');
  const retried = await runner.runExternalAgentTurn({ sessionId: sid, message: 'dup check', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  assert.equal(retried.externalAgent.status, 'completed');
  assert.equal(sends.filter((body) => body.content.text === 'dup check').length, 1, 'the retry reuses the first send');
  assert.equal(room.filter((m) => m.content.text === 'dup check').length, 1);
  assert.match(retried.text, /Done: PR #899 rebased\./);
  // The user's own message never comes back as a ChatGPT message.
  await acked();
  assert.equal((await sync.syncAllDots(true)).added, 0);
  assert.equal(session.getSession(sid).history.filter((m: any) => m.content === 'dup check' && m.channelLabel === 'ChatGPT').length, 0);

  // Replies the sync mirrored while a send was unanswered are not shown a second time by the retry.
  flags.dropPostAnswer = true;
  const dropped2 = await runner.runExternalAgentTurn({ sessionId: sid, message: 'dup check two', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  assert.equal(dropped2.externalAgent.status, 'failed');
  await Promise.all([repliesArrived(), acked()]);
  assert.equal((await sync.syncAllDots(true)).added, 2, 'the sync shows the reply while the send is still unanswered');
  const retried2 = await runner.runExternalAgentTurn({ sessionId: sid, message: 'dup check two', sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  assert.equal(sends.filter((body) => body.content.text === 'dup check two').length, 1);
  assert.equal(retried2.text, DOT_ALREADY_TEXT);
  await acked();
  assert.equal((await sync.syncAllDots(true)).added, 0);

  const run = (message: string) => runner.runExternalAgentTurn({ sessionId: sid, message, sendSSE: () => undefined }, session.getSessionExternalAgent(sid)!);
  const posted = (text: string) => sends.filter((body) => body.content.text === text).length;
  const settle = async () => { await Promise.all([repliesArrived(), acked()]); await sync.syncAllDots(true); };

  // A retry long after the lost answer is still not posted twice: an unanswered send has no time limit.
  flags.dropPostAnswer = true;
  assert.equal((await run('late retry')).externalAgent.status, 'failed');
  const stale = sync.getUncertainSends(ROOM).find((entry) => !entry.landedAt)!;
  sync.addUncertainSend(ROOM, { ...stale, at: Date.now() - 3 * 60 * 60_000 });
  assert.equal((await run('late retry')).externalAgent.status, 'completed');
  assert.equal(posted('late retry'), 1, 'a retry hours later reuses the first send');
  assert.equal(sync.getUncertainSends(ROOM).length, 0);
  await settle();

  // Something else sent in between does not forget the unanswered send.
  flags.dropPostAnswer = true;
  assert.equal((await run('first words')).externalAgent.status, 'failed');
  assert.equal((await run('other words')).externalAgent.status, 'completed');
  assert.equal(sync.getUncertainSends(ROOM).length, 1, 'the unanswered send is still remembered');
  assert.equal((await run('first words')).externalAgent.status, 'completed');
  assert.equal(posted('first words'), 1, 'sending something else in between does not make the retry post again');
  assert.equal(posted('other words'), 1);
  await settle();

  // The sync finds that an unanswered send did arrive and says so once. The same words sent again are
  // answered without posting; sent once more they are a deliberate repeat and go out.
  flags.dropPostAnswer = true;
  assert.equal((await run('noted words')).externalAgent.status, 'failed');
  await settle();
  assert.ok(session.getSession(sid).history.some((m: any) => m.content === sync.dotLandedText('noted words')), 'the chat says the message did arrive');
  assert.equal((await sync.syncAllDots(true)).added, 0, 'said once');
  assert.equal(session.getSession(sid).history.filter((m: any) => m.content === sync.dotLandedText('noted words')).length, 1);
  const noted = await run('noted words');
  assert.equal(noted.text, DOT_ALREADY_TEXT);
  assert.equal(posted('noted words'), 1);
  await run('noted words');
  assert.equal(posted('noted words'), 2, 'the same words sent once more are a new message');
  await settle();

  // An unanswered send that never arrived is forgotten once the history shows it is not there; the retry posts once.
  const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
  sync.addUncertainSend(ROOM, { token: 'never-arrived-token', textHash: hash('ghost words'), at: Date.now() - 30 * 60_000 });
  // One sent five minutes ago could still be on its way: absence from the history is not enough yet.
  sync.addUncertainSend(ROOM, { token: 'too-young-token', textHash: hash('young words'), at: Date.now() - 5 * 60_000 });
  // One sent before the history begins cannot be judged from it at all.
  sync.addUncertainSend(ROOM, { token: 'before-history-token', textHash: hash('old words'), at: T0 - 24 * 60 * 60_000 });
  await sync.syncAllDots(true);
  assert.deepEqual(sync.getUncertainSends(ROOM).map((entry) => entry.token), ['too-young-token', 'before-history-token']);
  await run('ghost words');
  assert.equal(posted('ghost words'), 1);
  await settle();

  // A retry that ChatGPT refuses says nothing about the first attempt: it stays remembered, with its token.
  flags.postStatus = 429;
  assert.equal((await run('young words')).externalAgent.status, 'failed');
  flags.postStatus = 0;
  assert.ok(sync.getUncertainSends(ROOM).some((entry) => entry.token === 'too-young-token'), 'a refused retry keeps the first attempt');
  assert.equal((await run('young words')).externalAgent.status, 'completed');
  assert.equal(sends[sends.length - 1].idempotency_token, 'too-young-token', 'the retry goes out with the first attempt\'s token');
  // A first attempt that is clearly refused leaves nothing behind.
  flags.postStatus = 400;
  assert.equal((await run('refused words')).externalAgent.status, 'failed');
  flags.postStatus = 0;
  assert.ok(!sync.getUncertainSends(ROOM).some((entry) => entry.textHash === hash('refused words')));
  await settle();

  // Unanswered sends are never pushed out by newer ones: past the limit a new send is refused instead.
  for (let i = 0; i < 49; i += 1) sync.addUncertainSend(ROOM, { token: `filler-${i}`, textHash: hash(`filler ${i}`), at: Date.now() });
  const full = await run('one too many');
  assert.equal(full.externalAgent.status, 'failed');
  assert.ok(full.text.includes(sync.DOT_TOO_MANY_TEXT));
  assert.equal(posted('one too many'), 0);
  assert.ok(sync.getUncertainSends(ROOM).some((entry) => entry.token === 'before-history-token'), 'the oldest unanswered send is still there');
  for (let i = 0; i < 49; i += 1) sync.clearUncertainSend(ROOM, `filler-${i}`);
  sync.clearUncertainSend(ROOM, 'before-history-token');
  assert.equal(sync.getUncertainSends(ROOM).length, 0);

  // ChatGPT can't be read to check an unanswered send: the message is not sent blind.
  flags.dropPostAnswer = true;
  assert.equal((await run('blind words')).externalAgent.status, 'failed');
  flags.getStatus = 503;
  const blind = await run('blind words');
  assert.equal(blind.externalAgent.status, 'failed');
  assert.ok(blind.text.includes(DOT_UNCHECKED_TEXT), 'the chat says why it was not sent');
  assert.equal(posted('blind words'), 1, 'nothing is posted while the earlier send cannot be checked');
  flags.getStatus = 0;
  assert.equal((await run('blind words')).externalAgent.status, 'completed');
  assert.equal(posted('blind words'), 1);
  await settle();

  // A room saved before several unanswered sends could be kept still reads its single entry.
  {
    const { getConfig } = require('../../config/config') as typeof import('../../config/config');
    const stateFile = path.join(getConfig().getConfigDir(), 'dots', 'state.json');
    await sync.flushDotsState(); // state writes are async now: wait until they reach disk
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    saved.rooms[ROOM].uncertain = { token: 'legacy-token', textHash: 'x', at: Date.now() };
    fs.writeFileSync(stateFile, JSON.stringify(saved));
    assert.deepEqual(sync.getUncertainSends(ROOM).map((entry) => entry.token), ['legacy-token']);
    sync.clearUncertainSend(ROOM, 'legacy-token');
    assert.equal(sync.getUncertainSends(ROOM).length, 0);

    // A save that keeps failing rejects flushDotsState (a send then fails closed instead of posting
    // with an unsaved token); readers still see the unsaved state, and it lands once the disk recovers.
    const realRename = fs.promises.rename;
    (fs.promises as any).rename = async () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
    try {
      sync.rememberSeen('room-save-fails', ['m-unsaved']);
      await assert.rejects(sync.flushDotsState(), /could not be saved: EBUSY/);
      assert.ok(sync.getSeenIds('room-save-fails').has('m-unsaved'), 'unsaved state stays visible');
    } finally {
      (fs.promises as any).rename = realRename;
    }
    await sync.flushDotsState();
    assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).rooms['room-save-fails'].seen.includes('m-unsaved'), 'saved after recovery');

    // Exit while an older async write is stuck and its tmp file cannot be removed (EBUSY): that older
    // rename may still land after the exit save, so the exit save also leaves a newer recovery snapshot
    // and the next start adopts it instead of the stale state.json.
    const recoveryFile = `${stateFile}.exit.json`;
    const realUnlinkSync = fs.unlinkSync;
    let releaseRename: (() => void) | null = null;
    (fs.promises as any).rename = () => new Promise<void>((resolve) => { releaseRename = resolve; });
    try {
      sync.rememberSeen('room-exit', ['m-old']);
      for (let i = 0; i < 50 && !releaseRename; i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.ok(releaseRename, 'the older write is stuck in rename');
      sync.rememberSeen('room-exit', ['m-new']);
      (fs as any).unlinkSync = () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
      sync.__writeDotsExitSnapshotForTests();
    } finally {
      (fs as any).unlinkSync = realUnlinkSync;
      (fs.promises as any).rename = realRename;
    }
    const recovery = JSON.parse(fs.readFileSync(recoveryFile, 'utf8'));
    assert.deepEqual(recovery.rooms['room-exit'].seen.slice(-2), ['m-old', 'm-new'], 'recovery snapshot holds the newest state');
    // The stuck older rename lands after the exit save and the process dies.
    const stale = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stale.rooms['room-exit'] = { ...recovery.rooms['room-exit'], seen: ['m-old'] };
    stale.savedAt = Number(recovery.savedAt) - 5;
    fs.writeFileSync(stateFile, JSON.stringify(stale));
    sync.__simulateDotsProcessDeathForTests();
    assert.ok(sync.getSeenIds('room-exit').has('m-new'), 'the newer recovery snapshot wins over the stale state.json');
    await sync.flushDotsState();
    for (let i = 0; i < 50 && fs.existsSync(recoveryFile); i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).rooms['room-exit'].seen.includes('m-new'), 'adopted state is saved to state.json');
    assert.equal(fs.existsSync(recoveryFile), false, 'recovery file removed once saved');
    // An exit with nothing stuck writes state.json only, no recovery file.
    sync.rememberSeen('room-exit', ['m-clean']);
    sync.__writeDotsExitSnapshotForTests();
    assert.equal(fs.existsSync(recoveryFile), false, 'no recovery file when the queued write could be cancelled');
    assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).rooms['room-exit'].seen.includes('m-clean'));
    await sync.flushDotsState();
    // An older recovery snapshot left behind is ignored and removed.
    fs.writeFileSync(recoveryFile, JSON.stringify({ version: 1, rooms: { 'room-exit': { sessionId: 'x', seen: ['m-ancient'] } }, savedAt: 1 }));
    sync.__simulateDotsProcessDeathForTests();
    assert.equal(sync.getSeenIds('room-exit').has('m-ancient'), false, 'an older recovery snapshot does not win');
    for (let i = 0; i < 50 && fs.existsSync(recoveryFile); i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(fs.existsSync(recoveryFile), false, 'stale recovery file removed');
    void releaseRename;
  }

  // A whole page of new messages means older ones may be missing: the chat says so.
  for (let i = 0; i < 40; i += 1) room.push(msg(DOT_AUTHOR, `burst ${i}`, { message_metadata: { turn_trigger: 'parent_notification' } }));
  assert.equal((await sync.syncAllDots(true)).added, 32);
  assert.ok(session.getSession(sid).history.some((m: any) => m.content === sync.DOT_GAP_TEXT));

  const beforeGaps = () => session.getSession(sid).history.filter((m: any) => m.content === sync.DOT_GAP_TEXT).length;
  const gaps = beforeGaps();
  const texts = Array.from({ length: 50 }, (_, i) => `recovery-test-${i}`);
  for (const text of texts) room.push(msg(DOT_AUTHOR, text));
  paging = 'fail';
  await assert.rejects(sync.syncDotRoom((await api.listDots())[0]), (err: any) => err.status === 429);
  paging = 'ok';
  assert.equal((await sync.syncAllDots(true)).added, 50);
  assert.deepEqual(session.getSession(sid).history.map((m: any) => m.content).filter((t: any) => texts.includes(t)), texts);
  assert.equal((await sync.syncAllDots(true)).added, 0);
  assert.equal(beforeGaps(), gaps);

  // The opening window is bounded by raw rows, not just printable messages.
  const template = (await api.listDots())[0];
  for (const deleted of [19, 20]) {
    const dot = { ...template, roomId: `deleted${deleted}` };
    const history = Array.from({ length: 60 }, (_, i) => msg(DOT_AUTHOR, `old-${i}`, { deleted_at: i >= 60 - deleted ? 'gone' : null }));
    rooms.set(dot.roomId, history);
    assert.equal((await sync.syncDotRoom(dot)).added, 20 - deleted);
    sync.__simulateDotsProcessDeathForTests();
    cursorCalls = 0;
    assert.equal((await sync.syncDotRoom(dot)).added, 0, 'a wider poll must not resurrect the old 40');
    assert.equal(cursorCalls, 0, 'a deleted anchor still ends pagination');
    history.push(msg(DOT_AUTHOR, 'after deleted window'));
    assert.equal((await sync.syncDotRoom(dot)).added, 1);
  }

  for (const precision of ['micro', 'tied', 'millis']) {
    const dot = { ...template, roomId: `boundary${precision}` };
    const stamp = (i: number) => precision === 'millis' ? new Date(T0 + i).toISOString()
      : new Date(T0).toISOString().replace('Z', `${String(precision === 'tied' ? 100 : 100 + i).padStart(3, '0')}Z`);
    const history = [msg(DOT_AUTHOR, 'anchor', { created_at: stamp(0) })];
    rooms.set(dot.roomId, history);
    const initial = await sync.syncDotRoom(dot);
    assert.equal(initial.added, 1);
    sync.__simulateDotsProcessDeathForTests();
    history.unshift(msg(DOT_AUTHOR, 'before window', { created_at: stamp(-1) }));
    const arrivals = Array.from({ length: 33 }, (_, i) => `arrival-${i + 1}`);
    arrivals.forEach((text, i) => history.push(msg(DOT_AUTHOR, text, { created_at: stamp(i + 1) })));
    cursorCalls = 0;
    assert.equal((await sync.syncDotRoom(dot)).added, 33, precision);
    assert.equal(cursorCalls, 1);
    sync.__simulateDotsProcessDeathForTests();
    assert.equal((await sync.syncDotRoom(dot)).added, 0);
    assert.deepEqual(session.getSession(initial.sessionId).history.map(m => m.content), ['anchor', ...arrivals]);
  }

  // A room saved before syncHead existed stops at the first page that already holds a
  // mirrored message; it does not walk back to its first-import floor.
  await sync.flushDotsState();
  const legacyFile = path.join((require('../../config/config') as typeof import('../../config/config')).getConfig().getConfigDir(), 'dots', 'state.json');
  const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  for (const r of Object.values(legacy.rooms) as any[]) delete r.syncHead;
  fs.writeFileSync(legacyFile, JSON.stringify(legacy));
  sync.__simulateDotsProcessDeathForTests();
  room.push(msg(DOT_AUTHOR, 'after-upgrade'));
  cursorCalls = 0;
  assert.equal((await sync.syncAllDots(true)).added, 1);
  assert.equal(cursorCalls, 0, 'legacy room does not page back to its first-import floor');
  assert.equal(beforeGaps(), gaps);
  paging = '';

  // A token ChatGPT rejects early is retried once with a fresh sign-in: the sync carries on, Dots stays ready.
  const forcedBefore = forcedRefreshes;
  flags.rejectOnce = 1;
  room.push(msg(DOT_AUTHOR, 'after a token refresh', { message_metadata: { turn_trigger: 'parent_notification' } }));
  assert.equal((await sync.syncAllDots(true)).added, 1);
  assert.equal(forcedRefreshes, forcedBefore + 1, 'one forced refresh');
  assert.equal(store.getExternalAgentEntry('openai-dots').lastStatus, 'ready');

  // Two requests rejected at the same moment: one refresh, both retried with the new token, neither says signed out.
  api.setDotsAuthForTests(fixtureAuth);
  flags.rejectOnce = 2;
  const both = await Promise.all([api.listRoomMessages(ROOM, 5), api.listRoomMessages(ROOM, 5)]);
  assert.equal(both.length, 2);
  assert.equal(forcedRefreshes, forcedBefore + 2, 'one shared refresh for both');
  // A rejection is still a rejection when its body is HTML: a 401 page, or a 403 page without a Cloudflare challenge.
  for (const status of [401, 403]) {
    api.setDotsAuthForTests(fixtureAuth);
    flags.htmlRejectStatus = status;
    flags.htmlRejectCount = 1;
    const refreshesBefore = forcedRefreshes;
    assert.ok((await api.listRoomMessages(ROOM, 5)).length > 0, `HTML ${status} is retried with a fresh token`);
    assert.equal(forcedRefreshes, refreshesBefore + 1);
    flags.htmlRejectCount = 2;
    await assert.rejects(api.listRoomMessages(ROOM, 5), (error: any) => api.isDotsAuthError(error), `a repeated HTML ${status} is a rejected sign-in`);
    flags.htmlRejectCount = 0;
  }
  // The refresh itself fails for a moment: that request and the next one inside the cooldown are
  // temporary failures, never a rejected sign-in, and the refresh is not hammered.
  api.setDotsAuthForTests(fixtureAuth);
  refreshFails = true;
  const refreshesBeforeFail = forcedRefreshes;
  for (let i = 0; i < 2; i += 1) {
    flags.rejectOnce = 1;
    await assert.rejects(api.listRoomMessages(ROOM, 5), (error: any) => error instanceof api.DotsApiError && !api.isDotsAuthError(error), `a failed refresh is temporary (request ${i + 1})`);
    flags.rejectOnce = 0;
  }
  assert.equal(forcedRefreshes, refreshesBeforeFail + 1, 'one refresh attempt inside the cooldown');
  refreshFails = false;
  api.setDotsAuthForTests(fixtureAuth);
  const forcedBeforeEdge = forcedRefreshes;

  // Cloudflare's bot check is temporary: no sign-out and no token refresh.
  flags.edgeBlock = true;
  const blocked = await sync.syncAllDots(true).catch((error: any) => ({ failed: String(error?.message || error) }));
  assert.match(String((blocked as any).failed || ''), /Cloudflare/);
  assert.equal(store.getExternalAgentEntry('openai-dots').lastStatus, 'ready', 'a Cloudflare block is not a sign-out');
  assert.equal(forcedRefreshes, forcedBeforeEdge);
  assert.equal(api.isDotsAuthError(new api.DotsApiError('x', 403)), false);
  flags.edgeBlock = false;

  // A sign-in that stays rejected (even after a fresh token) pauses the sync...
  api.setDotsAuthForTests(fixtureAuth); // forget the refresh throttle
  flags.getStatus = 401;
  const rejected = await sync.syncAllDots(true).catch((error: any) => ({ failed: String(error?.message || error) }));
  assert.ok((rejected as any).failed || (rejected as any).errors?.length, 'the failure is reported');
  assert.equal(store.getExternalAgentEntry('openai-dots').lastStatus, 'signed_out');
  assert.equal(store.getExternalAgentEntry('openai-dots').enabled, true, 'the user\'s on/off choice is untouched');
  assert.equal(sync.dotsEnabled(), false);
  // ...and the poller re-checks on its own with backoff, instead of waiting for the user to toggle it.
  const heal = () => registry.verifyExternalAgent('openai-dots');
  sync.resetDotsHealForTests();
  assert.equal(await sync.runDotsPollTick(heal), 'still_down');
  assert.equal(await sync.runDotsPollTick(heal), 'waiting', 'backs off after a failed check');
  flags.getStatus = 0;
  sync.resetDotsHealForTests();
  assert.equal(await sync.runDotsPollTick(heal), 'healed');
  assert.equal(sync.dotsEnabled(), true, 'reconnected without a toggle');
  assert.equal(await sync.runDotsPollTick(heal), 'synced');

  // A temporary failure at the last check (ChatGPT down) is also re-checked when the user sends.
  store.updateExternalAgentEntry('openai-dots', { lastStatus: 'error', lastStatusText: 'ChatGPT returned 503.' });
  const resumed = await run('after a hiccup');
  assert.equal(resumed.externalAgent.status, 'completed', 'the send re-checks instead of refusing');
  assert.equal(posted('after a hiccup'), 1);
  assert.equal(store.getExternalAgentEntry('openai-dots').lastStatus, 'ready');
  await settle();

  // Turned off, the poller does nothing.
  store.updateExternalAgentEntry('openai-dots', { enabled: false });
  assert.equal(await sync.runDotsPollTick(heal), 'off');
  store.updateExternalAgentEntry('openai-dots', { enabled: true });

  // Off: sync stops; the chat stays.
  session.flushSession(sid);
  const listed = () => session.listSessionSummaries({ scope: 'all', limit: 500 }).sessions.some((row: any) => row.id === sid);
  store.updateExternalAgentEntry('openai-dots', { enabled: true });
  assert.equal(listed(), true, 'a dot chat is listed while OpenAI Dots is on');
  await registry.disableExternalAgent('openai-dots');
  assert.deepEqual(await sync.syncAllDots(true), { dots: 0, added: 0, sessions: [] });
  assert.ok(session.getSession(sid).history.length >= 7);
  // ...but not listed in the sidebar/drawer while it is off, and listed again once it is back on.
  assert.equal(listed(), false, 'a dot chat is hidden from chat lists while OpenAI Dots is off');
  store.updateExternalAgentEntry('openai-dots', { enabled: true });
  assert.equal(listed(), true, 'turning OpenAI Dots back on lists the same chat again');
  store.updateExternalAgentEntry('openai-dots', { enabled: false });

  await sync.flushDotsState();
  // The real turn runner opens recall SQLite. Windows cannot unlink a live database.
  const memory = require('../memory-index/index') as typeof import('../memory-index/index');
  await memory.shutdownMemoryIndexRefreshWorker();
  memory.closeSqliteMemoryConnections();
  (require('../memory-index/recall-index') as typeof import('../memory-index/recall-index')).closeRecallIndex(process.env.PROMETHEUS_WORKSPACE_DIR!);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  console.log('dots regression: ok (fake chatgpt.com backend, fixture sign-in)');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
