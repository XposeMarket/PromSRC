'use strict';
require('tsx/cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-poll-load-'));
for (const key of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'PROMETHEUS_WORKSPACE_DIR', 'HOME', 'USERPROFILE', 'APPDATA']) process.env[key] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');

async function main() {
  const config = require('../src/config/config.ts').getConfig();
  config.getConfigDir = config.getWorkspacePath = () => root;
  const sessions = require('../src/gateway/session.ts');
  const meter = require('../src/gateway/routes/chat/context-window.ts');
  const { TelegramChannel } = require('../src/gateway/comms/telegram-channel.ts');
  const bridge = require('../src/gateway/comms/broadcaster.ts');
  const dir = sessions.getSessionStorageDirectory();
  assert.equal(dir, path.join(root, 'sessions'));
  const raw = path.join(root, 'tool-observations', 'raw', 'long_thread');
  fs.mkdirSync(raw, { recursive: true });
  const text = 'abcdefghij'.repeat(1000);
  for (let i = 0; i < 229; i++) fs.writeFileSync(path.join(raw, String(i)), text);
  fs.mkdirSync(path.join(raw, 'ignore-subdirectory'));
  const original = fs.promises.readFile;
  let reads = 0, active = 0, peak = 0, ticks = 0;
  fs.promises.readFile = async function(file, ...args) {
    if (path.dirname(String(file)) !== raw) return original.call(this, file, ...args);
    reads++; peak = Math.max(peak, ++active);
    try { return await original.call(this, file, ...args); } finally { active--; }
  };
  const session = { history: [], lastActiveAt: 1 };
  const get = (tokenizer = 'heuristic') => meter.estimateStoredThreadFootprint('long_thread', session, { tokenizer }, { storedObservationTokens: 27 });
  const pulse = setInterval(() => ticks++, 1);
  const sync = {};
  for (const key of ['readdirSync', 'readFileSync', 'statSync']) {
    sync[key] = fs[key];
    fs[key] = function(file, ...args) {
      if (String(file).startsWith(raw)) throw new Error('sync raw I/O: ' + key);
      return sync[key].call(this, file, ...args);
    };
  }
  let result;
  try {
    const values = await Promise.all([get(), get(), get(), get()]);
    result = values[0];
    assert.ok(values.every(value => value === result));
    assert.equal(result.rawToolResultFiles, 229);
    assert.equal(result.rawToolResultBytes, 229 * text.length);
    assert.equal(result.rawToolResultTokens, 229 * 2500);
    assert.equal(result.fullStoredThreadTokens, result.sessionJsonTokens + 27 + 229 * 2500);
    assert.equal(reads, 229);
    assert.ok(peak <= 4 && ticks > 0);
  } finally { clearInterval(pulse); Object.assign(fs, sync); fs.promises.readFile = original; }
  console.log(`meter: 4 polls, ${reads} raw reads, peak ${peak}, ${ticks} heartbeat ticks`);
  fs.writeFileSync(path.join(raw, '0'), 'short');
  session.lastActiveAt++;
  assert.equal((await get()).rawToolResultTokens, 228 * 2500 + 2);
  assert.equal((await get('llama')).rawToolResultTokens, 228 * Math.ceil(text.length / 3.4) + 2);
  // Results that have been on disk a while are never touched again.
  for (let i = 1; i < 229; i++) fs.utimesSync(path.join(raw, String(i)), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  await meter.estimateToolObservationRawTokens('long_thread', { tokenizer: 'heuristic' });
  const stat = fs.promises.stat;
  let stats = 0;
  fs.promises.stat = (file, ...args) => { if (path.dirname(String(file)) === raw) stats++; return stat(file, ...args); };
  try { assert.equal((await meter.estimateToolObservationRawTokens('long_thread', { tokenizer: 'heuristic' })).tokens, 228 * 2500 + 2); }
  finally { fs.promises.stat = stat; }
  assert.equal(stats, 2, 'only the new result and the subdirectory are checked again');

  // Usage totals: a repeat poll parses nothing, a new row adds only itself.
  const usageRow = (n, extra = {}) => JSON.stringify({ sessionId: 'long_thread', timestamp: new Date().toISOString(), source: 'provider', callType: 'chat', agentId: 'main', inputTokens: n, totalTokens: n, estimatedProviderInputTokens: n, ...extra }) + '\n';
  const ledger = path.join(root, 'model-usage.jsonl');
  fs.writeFileSync(ledger, usageRow(1) + usageRow(2));
  const before = await meter.aggregateSessionModelUsage('long_thread');
  assert.deepEqual([before.calls, before.totalTokens, before.lastContextCall.inputTokens], [2, 3, 2]);
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (...args) => { if (String(args[0]).includes('long_thread')) parsed++; return parse(...args); };
  try {
    assert.deepEqual(await meter.aggregateSessionModelUsage('long_thread'), before);
    assert.equal(parsed, 0, 'an unchanged thread costs no row reads');
    fs.appendFileSync(ledger, usageRow(4, { agentId: 'helper' }));
    const after = await meter.aggregateSessionModelUsage('long_thread');
    assert.equal(parsed, 2, 'one new row: indexed once, summed once');
    assert.deepEqual([after.calls, after.totalTokens, after.lastCall.inputTokens, after.lastContextCall.inputTokens], [3, 7, 4, 2]);
    assert.equal(before.calls, 2, 'an earlier result is not changed later');
  } finally { JSON.parse = parse; }
  fs.writeFileSync(ledger, usageRow(9));
  assert.equal((await meter.aggregateSessionModelUsage('long_thread')).totalTokens, 9, 'a replaced ledger starts over');
  const kept = usageRow(0, { sessionId: 'other' }).repeat(100);
  fs.writeFileSync(ledger, kept + usageRow(1));
  await meter.aggregateSessionModelUsage('long_thread');
  fs.writeFileSync(ledger, kept + usageRow(9) + usageRow(2));
  assert.equal((await meter.aggregateSessionModelUsage('long_thread')).totalTokens, 11, 'so does one rewritten past its first rows');

  assert.deepEqual(await meter.estimateToolObservationRawTokens('missing', { tokenizer: 'heuristic' }), { files: 0, tokens: 0, bytes: 0 });

  const summaries = {};
  function seed(id, channel, time, role = 'user') {
    const row = { id, channel, createdAt: 1, lastActiveAt: time, messageCount: 1 };
    summaries[id] = row;
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ ...row, history: [{ role, content: 'hello', timestamp: time }] }));
  }
  for (let i = 0; i < 120; i++) seed('mobile_' + i, 'mobile', 999);
  seed('telegram_11_old', 'telegram', 10);
  seed('telegram_11_new', 'telegram', 30);
  seed('telegram_22_other', 'telegram', 80);
  seed('telegram_11_empty', 'telegram', 90, 'assistant');
  seed('hinted', 'web', 100);
  bridge.setSessionChannelHint('hinted', { channel: 'telegram', userId: 22 });
  seed('bridged', 'telegram', 50);
  bridge.setSessionChannelHint('bridged', { channel: 'telegram', userId: 11 });
  // The newer legacy chat becomes eligible only after index repair.
  for (const [id, time] of [['web_legacy', 130], ['web_mixed', 120]]) {
    summaries[id] = { id, channel: 'web', lastOrigin: { channel: 'web' }, messageCount: 2, createdAt: 1, lastActiveAt: time };
  }
  summaries.web_mixed.resumeChannel = 'telegram';
  delete summaries.telegram_11_new;
  fs.writeFileSync(path.join(dir, '_index.json'), JSON.stringify({ summaries, updatedAt: Date.now() }));
  const channel = Object.create(TelegramChannel.prototype);
  channel.listResumeSessions = () => { throw Error('auto-resume built the full menu'); };
  const coldPaths = new Set(Array.from({ length: 120 }, (_, i) => path.join(dir, `mobile_${i}.json`)));
  const blocked = [];
  const originals = { readFileSync: fs.readFileSync, statSync: fs.statSync };
  try {
    for (const [key, original] of Object.entries(originals)) {
      fs[key] = function(file, ...args) {
        if (coldPaths.has(String(file))) {
          blocked.push(`${key}: ${file}`); // Lookup catches unreadable candidates; record attempts too.
          throw new Error(blocked.at(-1));
        }
        return original.call(this, file, ...args);
      };
    }
    assert.equal(channel.getTelegramSessionId(11), 'bridged');
    assert.equal(blocked.length, 0, `unexpected cold transcript I/O: ${blocked[0]}`);
  } finally { Object.assign(fs, originals); }
  bridge.linkTelegramSession(11, 'mobile_5');
  assert.equal(channel.getTelegramSessionId(11), 'mobile_5');
  bridge.unlinkTelegramSession(11);
  bridge.setSessionChannelHint('bridged', { channel: 'telegram', userId: 22 });
  assert.equal(channel.getTelegramSessionId(11), 'telegram_11_new');
  assert.equal(channel.getTelegramSessionId(33), 'telegram_33');
  for (const id of ['web_legacy', 'web_mixed']) {
    const time = summaries[id].lastActiveAt;
    const history = [{ role: 'user', content: 'hello', timestamp: time - 1, channel: 'telegram' },
      { role: 'user', content: 'continued on web', timestamp: time, channel: 'web' }];
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, channel: 'web', lastActiveAt: time, history }));
    assert.equal(sessions.getLoadedSession(id), undefined);
  }
  for (let i = 0; i < 120; i++) assert.equal(sessions.getLoadedSession('mobile_' + i), undefined);
  bridge.unlinkTelegramSession(11);
  assert.equal(channel.getTelegramSessionId(11), 'web_mixed');
  assert.equal(sessions.getLoadedSession('web_legacy'), undefined);
  sessions.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 50, offset: 0 });
  await sessions.waitForSessionIndexRepair();
  assert.equal(sessions.getSessionSummaryById('web_legacy')?.resumeChannel, 'telegram');
  assert.equal(sessions.getLoadedSession('web_legacy'), undefined);
  bridge.unlinkTelegramSession(11);
  const winner = channel.getTelegramSessionId(11);
  assert.equal(winner, 'web_legacy');
  const picker = Object.create(TelegramChannel.prototype);
  assert.equal(picker.listResumeSessionsByChannel('telegram', 11)[0]?.sessionId, winner);
  console.log('Telegram: no unrelated cold I/O; shortlist, owner, hints, linked path, backfill and picker parity passed');
}
main().then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) { fs.rmSync(root, { recursive: true, force: true }); process.exit(code); }
