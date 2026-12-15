import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function importSource(relativePath) {
  return import(pathToFileURL(path.join(root, relativePath)).href);
}

// Exercise the actual persistence ladder with a controllable clock and quota.
{
  const source = fs.readFileSync(path.join(root, 'web-ui/src/pages/ChatPage.js'), 'utf8');
  const ladder = source.slice(source.indexOf('let lastSavedChatSessions ='), source.indexOf('function isSessionTitleCommandMessage'));
  let now = 1, attempts = 0, saved;
  const flush = new Function('window', 'localStorage', 'Date', 'console', 'createSessionPersistenceScheduler', 'sanitizeChatSessionsForStorage', 'releaseBackgroundAgentWorkQuota', 'CHAT_SESSIONS_KEY', ladder + '\nreturn saveChatSessions;')(
    {chatSessions:[{id:'retry'}]}, {setItem(_, s){ attempts++; if (now < 100) throw new Error('quota'); saved = s; }}, {now:()=>now}, {warn(){},error(){}}, ()=>({}), s=>s, ()=>0, 'test');
  flush(); flush(); assert.equal(attempts, 3);
  now += 31000; flush(); flush(); assert.equal(attempts, 4); assert.equal(JSON.parse(saved)[0].id, 'retry');
}
const pairs = [
  ['web-ui/src/features/chat/core/final-response.js', 'generated/public-web-ui/static/features/chat/core/final-response.js'],
  ['web-ui/src/features/chat/core/error-presentation.js', 'generated/public-web-ui/static/features/chat/core/error-presentation.js'],
  ['web-ui/src/features/chat/core/slash-commands.js', 'generated/public-web-ui/static/features/chat/core/slash-commands.js'],
  ['web-ui/src/features/chat/core/background-agent-work.js', 'generated/public-web-ui/static/features/chat/core/background-agent-work.js'],
  ['web-ui/src/chat-final-response.js', 'generated/public-web-ui/static/chat-final-response.js'],
  ['web-ui/src/chat-error-presentation.js', 'generated/public-web-ui/static/chat-error-presentation.js'],
  ['web-ui/src/chat-slash-commands.js', 'generated/public-web-ui/static/chat-slash-commands.js'],
  ['web-ui/src/background-agent-work.js', 'generated/public-web-ui/static/background-agent-work.js'],
];

for (const [sourcePath, generatedPath] of pairs) {
  assert.equal(
    fs.readFileSync(path.join(root, sourcePath), 'utf8').replace(/\r\n/g, '\n'),
    fs.readFileSync(path.join(root, generatedPath), 'utf8').replace(/\r\n/g, '\n'),
    `${sourcePath} must match its public mirror`,
  );
}

const finalResponse = await importSource('web-ui/src/features/chat/core/final-response.js');
assert.equal(finalResponse.appendFinalResponseDelta('hello', ' world'), 'hello world');
assert.equal(finalResponse.appendFinalResponseDelta('abc', 'abcdef'), 'abcdef');
assert.equal(finalResponse.appendFinalResponseDelta('**', '**'), '****');
assert.equal(finalResponse.reconcileFinalResponse('preview', 'canonical'), 'canonical');
assert.equal(finalResponse.reconcileFinalResponse('preview', ''), 'preview');
const state = {};
assert.equal(finalResponse.beginFinalResponse(state), state);
assert.equal(state.finalResponseStarted, true);

const errors = await importSource('web-ui/src/features/chat/core/error-presentation.js');
assert.equal(errors.presentChatError({ code: 'SESSION_TURN_ACTIVE' }).key, 'session-turn-active');
assert.equal(errors.presentChatError({ mobileStreamDisconnected: true }).key, 'chat-connection-dropped');
assert.equal(errors.presentGoalAction('done', { goal: { id: 'g1', turnsUsed: 2 } }).title, 'Goal stopped');

const slash = await importSource('web-ui/src/features/chat/core/slash-commands.js');
const desktopCommands = slash.getChatSlashCommands('desktop').map((entry) => entry.command);
const mobileCommands = slash.getChatSlashCommands('mobile').map((entry) => entry.command);
assert.equal(desktopCommands.includes('/models'), false);
assert.equal(mobileCommands.includes('/models'), true);
assert.deepEqual(slash.mergeSlashCommandSkillIds('/visual make a chart', ['existing']), ['existing', 'interactive-visuals']);

// Writes expire runs older than the store's TTL, so fixtures use recent times.
const T0 = Date.now() - 60_000;
let backgroundRaw = JSON.stringify([
  { id: 'bg-cache-1', sessionId: 'session-cache', status: 'running', updatedAt: T0 + 1 },
]);
let backgroundWriteCount = 0;
let backgroundQuotaChars = Infinity;
globalThis.localStorage = {
  getItem(key) {
    return key === 'prometheus_background_agent_work_v1' ? backgroundRaw : null;
  },
  setItem(key, value) {
    if (key === 'prometheus_background_agent_work_v1') {
      if (String(value).length > backgroundQuotaChars) {
        const err = new Error('The quota has been exceeded.');
        err.name = 'QuotaExceededError';
        throw err;
      }
      backgroundWriteCount += 1;
      backgroundRaw = String(value);
    }
  },
};

const background = await importSource('web-ui/src/features/chat/core/background-agent-work.js');
const desktopBackgroundModule = await importSource('web-ui/src/features/chat/core/desktop-background-agent-work.js');
const desktopBackground = desktopBackgroundModule.createDesktopBackgroundAgentWork({
  mergeBackgroundAgentEvents: background.mergeBackgroundAgentEvents,
  mergeBackgroundAgentTraceEntries: background.mergeBackgroundAgentTraceEntries,
  normalizeBackgroundAgentWork: background.normalizeBackgroundAgentWork,
  readBackgroundAgentWork: background.readBackgroundAgentWork,
  writeBackgroundAgentWork: background.writeBackgroundAgentWork,
});
const normalized = background.normalizeBackgroundAgentWork({
  id: 'bg-1',
  sessionId: 'session-1',
  state: 'completed',
  result: 'done',
  processEntries: [{ type: 'tool', content: 'worked' }],
});
assert.equal(normalized.id, 'bg-1');
assert.equal(normalized.sessionId, 'session-1');
assert.equal(normalized.status, 'completed');
assert.equal(normalized.events.length, 1);
assert.equal(background.backgroundAgentPreview('a '.repeat(100), 20).length <= 20, true);
assert.equal(background.backgroundAgentAgeLabel(Date.now(), Date.now()), 'just now');
assert.equal(background.resolveBackgroundAgentIdentity('bg-1').name.length > 0, true);
const firstLiveEvent = desktopBackground.appendBackgroundAgentEvent([], {
  streamId: 'stream-test',
  seq: 1,
  type: 'tool',
  content: 'first',
});
const secondLiveEvent = desktopBackground.appendBackgroundAgentEvent(firstLiveEvent, {
  streamId: 'stream-test',
  seq: 2,
  type: 'result',
  content: 'second',
});
assert.deepEqual(secondLiveEvent.map((event) => event.seq), [1, 2]);
assert.equal(desktopBackground.appendBackgroundAgentEvent(secondLiveEvent, {
  streamId: 'stream-test',
  seq: 2,
  type: 'result',
  content: 'second',
}).length, 2, 'duplicate stream events must remain deduplicated');

const firstRead = background.readBackgroundAgentWork();
const secondRead = background.readBackgroundAgentWork();
assert.strictEqual(secondRead, firstRead, 'unchanged serialized background work should reuse the normalized array');
assert.equal(firstRead[0].id, 'bg-cache-1');

backgroundRaw = JSON.stringify([
  { id: 'bg-cache-2', sessionId: 'session-cache', status: 'completed', updatedAt: T0 + 2 },
]);
const changedRead = background.readBackgroundAgentWork();
assert.notStrictEqual(changedRead, secondRead, 'changed serialized background work must invalidate the cache');
assert.equal(changedRead[0].id, 'bg-cache-2');

const written = background.writeBackgroundAgentWork([
  { id: 'bg-cache-3', sessionId: 'session-cache', status: 'completed', updatedAt: T0 + 3 },
]);
assert.strictEqual(background.readBackgroundAgentWork(), written, 'writes should seed the same normalized cache used by reads');
assert.equal(written[0].id, 'bg-cache-3');

const writesBeforeDeferredPersist = backgroundWriteCount;
desktopBackground.persistBackgroundAgentWork({
  id: 'bg-live',
  sessionId: 'session-live',
  status: 'running',
  streamId: 'stream-test',
  lastSeq: 1,
  events: [firstLiveEvent[0]],
  updatedAt: T0 + 4,
});
desktopBackground.persistBackgroundAgentWork({
  id: 'bg-live',
  sessionId: 'session-live',
  status: 'running',
  streamId: 'stream-test',
  lastSeq: 2,
  events: secondLiveEvent,
  updatedAt: T0 + 5,
});
assert.equal(backgroundWriteCount, writesBeforeDeferredPersist, 'live persistence should be deferred');
desktopBackground.flushBackgroundAgentWorkPersistence();
assert.equal(backgroundWriteCount, writesBeforeDeferredPersist + 1, 'flush should coalesce deferred persistence into one write');
assert.deepEqual(
  background.findBackgroundAgentWork('bg-live', 'session-live').events.map((event) => event.seq),
  [1, 2],
);
desktopBackground.persistBackgroundAgentWork({
  id: 'bg-live',
  sessionId: 'session-live',
  status: 'running',
  streamId: 'stream-test',
  lastSeq: 3,
  events: [{ streamId: 'stream-test', seq: 3, type: 'tool', content: 'third' }],
  updatedAt: T0 + 6,
});
desktopBackground.flushBackgroundAgentWorkPersistence();
assert.deepEqual(
  background.findBackgroundAgentWork('bg-live', 'session-live').events.map((event) => event.seq),
  [1, 2, 3],
  'partial monotonic persistence must retain the existing event buffer',
);

// Size budget (Dec 15 2026: an unbounded 52M-char copy filled the origin quota
// and made every other localStorage write in the app fail).
const DAY = 24 * 60 * 60 * 1000;
const bulkyEvents = (streamId, count, chars) => Array.from({ length: count }, (_, index) => ({
  streamId, seq: index + 1, type: 'tool', content: `${index + 1}:${'x'.repeat(chars)}`,
}));
const budgetFixture = () => [
  { id: 'bg-big-live', sessionId: 's', status: 'running', updatedAt: T0 + 10, streamId: 'big', events: bulkyEvents('big', 1200, 400) },
  { id: 'bg-fresh-done', sessionId: 's', status: 'completed', updatedAt: T0 + 9, result: 'kept result' },
  { id: 'bg-zombie', sessionId: 's', status: 'running', updatedAt: T0 - 30 * DAY },
  { id: 'bg-ancient-done', sessionId: 's', status: 'completed', updatedAt: T0 - 90 * DAY, result: 'old' },
];
const fitted = background.fitBackgroundAgentWorkToBudget(
  budgetFixture().map(background.normalizeBackgroundAgentWork),
  { maxChars: 100_000 },
);
assert.deepEqual(fitted.map((record) => record.id), ['bg-big-live', 'bg-fresh-done'], 'zombie running and expired runs must be dropped');
assert.ok(JSON.stringify(fitted).length <= 100_000, 'the stored list must fit the character budget');
const bigLive = fitted[0];
assert.ok(bigLive.events.length > 0 && bigLive.events.length < 1200, 'an oversized run keeps only its newest events');
assert.equal(bigLive.events.at(-1).seq, 1200, 'trimming drops the oldest events, never the newest');
assert.equal(fitted[1].result, 'kept result', 'result text survives trimming');

const writtenBudget = background.writeBackgroundAgentWork(budgetFixture());
assert.ok(backgroundRaw.length <= background.BACKGROUND_AGENT_WORK_MAX_CHARS, 'writes apply the default budget');
assert.ok(!backgroundRaw.includes('bg-zombie'), 'writes drop zombie running records');
assert.strictEqual(background.readBackgroundAgentWork(), writtenBudget, 'a budgeted write still seeds the read cache');

// Quota full because of another key: retry small, then keep serving memory
// instead of re-parsing the stored copy and re-failing on every read.
backgroundRaw = '[]';
const fullBudgetChars = JSON.stringify(background.fitBackgroundAgentWorkToBudget(
  budgetFixture().map(background.normalizeBackgroundAgentWork),
)).length;
assert.ok(fullBudgetChars > 400_000, 'fixture must exceed the simulated quota at the default budget');
backgroundQuotaChars = 400_000;
const quotaRetry = background.writeBackgroundAgentWork(budgetFixture());
assert.ok(backgroundRaw.length > 2 && backgroundRaw.length <= background.BACKGROUND_AGENT_WORK_QUOTA_RETRY_CHARS,
  'a quota failure retries once with the small budget');
assert.equal(quotaRetry[0].id, 'bg-big-live', 'the quota retry keeps the newest run');
backgroundQuotaChars = 10;
const storedBefore = backgroundRaw;
const unsaved = background.writeBackgroundAgentWork(budgetFixture());
assert.equal(backgroundRaw, storedBefore, 'a failed write leaves the stored copy alone');
assert.ok(unsaved.length >= 1, 'a quota failure must not empty the in-memory list');
assert.strictEqual(background.readBackgroundAgentWork(), unsaved, 'after a quota failure reads reuse memory instead of re-parsing storage');
assert.ok(quotaRetry.length >= 1);

// Chat sessions hitting the quota can reclaim this rebuildable cache.
backgroundQuotaChars = Infinity;
backgroundRaw = JSON.stringify(budgetFixture().map(background.normalizeBackgroundAgentWork));
const bloated = backgroundRaw.length;
assert.ok(bloated > background.BACKGROUND_AGENT_WORK_QUOTA_RETRY_CHARS);
const freed = background.releaseBackgroundAgentWorkQuota();
assert.ok(freed > 0 && backgroundRaw.length <= background.BACKGROUND_AGENT_WORK_QUOTA_RETRY_CHARS, 'release shrinks the store to the quota-retry budget');
assert.equal(background.releaseBackgroundAgentWorkQuota(), 0, 'an already-small store frees nothing');

delete globalThis.localStorage;

for (const [wrapper, target] of [
  ['web-ui/src/chat-final-response.js', './features/chat/core/final-response.js'],
  ['web-ui/src/chat-error-presentation.js', './features/chat/core/error-presentation.js'],
  ['web-ui/src/chat-slash-commands.js', './features/chat/core/slash-commands.js'],
  ['web-ui/src/background-agent-work.js', './features/chat/core/background-agent-work.js'],
]) {
  const content = fs.readFileSync(path.join(root, wrapper), 'utf8');
  assert.match(content, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
}

console.log('Chat core contract passed.');
