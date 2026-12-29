// Saving a long chat rebuilds only what changed, writes exactly what a full
// rebuild would, and lets the gateway answer while it works.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSessionSnapshot, forgetSessionSnapshot, getSessionSnapshotStatus, runSessionSnapshot } from './session-snapshot';

type Row = Record<string, any>;
const trace = (n: number, seed: string): Row[] => Array.from({ length: n }, (_, i) => ({
  id: `${seed}-${i}`, type: 'tool', text: `${seed} row ${i} ünïcödé 🚀 `.repeat(3), args: { path: `/tmp/${i}`, list: [i, null, true, 1.5] }, skip: undefined,
}));

let scrubbed: Row[] = [];
const scrub = (message: Row): Row => {
  scrubbed.push(message);
  return { ...message, content: String(message.content || '').replace(/SECRET/g, '[x]'), extra: message.extra };
};

function checkBytes(): void {
  const history: Row[] = [
    { role: 'user', content: 'small SECRET question', timestamp: 1 },
    { role: 'assistant', content: 'big answer', timestamp: 2, liveTraceEntries: trace(120, 'one') },
    { role: 'assistant', content: 'another', timestamp: 3, liveTraceEntries: trace(150, 'two'), processEntries: trace(20, 'p') },
  ];
  const shell: Row = { id: 's', title: 'Ünï "quoted"', missing: undefined, history: 'ignored', latestContextSummary: null, n: 4 };
  const save = (label: string, rebuilt?: Row[]) => {
    scrubbed = [];
    const { chunks, weight } = runSessionSnapshot(buildSessionSnapshot('bytes', shell, history, scrub));
    const done = scrubbed.slice();
    const expected = JSON.stringify({ ...shell, history: history.map(scrub) });
    assert.equal(Buffer.concat(chunks).toString('utf8'), expected, `${label}: same file as a full rebuild`);
    assert.ok(weight > 0);
    if (rebuilt) assert.deepEqual(done.map((row) => history.indexOf(row)), rebuilt.map((row) => history.indexOf(row)), `${label}: rebuilds only what changed`);
  };
  save('first save', [...history]);
  save('nothing changed', [history[0]]);

  history[1].liveTraceEntries[60].args.list[2] = false;
  save('one value deep inside an old trace', [history[0], history[1]]);
  history[2].processEntries.push({ id: 'new', content: 'late row' });
  save('row added in place', [history[0], history[2]]);
  history[1].liveTraceEntries[3].text += '!';
  history[2].fileChanges = { files: ['a.ts'] };
  save('field added and text edited', [...history]);
  delete history[2].fileChanges;
  save('field removed', [history[0], history[2]]);
  const { role, ...rest } = history[1].liveTraceEntries[5]; // same values, other key order
  history[1].liveTraceEntries[5] = { role, ...rest, id: rest.id };
  save('row replaced by a copy');
  history[1].liveTraceEntries[7].text = undefined;
  save('value became undefined', [history[0], history[1]]);
  history[1].liveTraceEntries[8].args = [];
  save('object became an array', [history[0], history[1]]);
  history[1].liveTraceEntries[8].args = {};
  save('array became an object', [history[0], history[1]]);
  history[1].liveTraceEntries[9].text = 'lone \ud800 surrogate';
  save('text that is not valid UTF-16', [history[0], history[1]]);
  history[1].when = new Date(0);
  save('a value plain JSON does not hold', [history[0], history[1]]);
  save('...is never kept', [history[0], history[1]]);
  delete history[1].when;
  save('plain again', [history[0], history[1]]);
  save('and kept again', [history[0]]);
  for (let i = 0; i < history.length; i++) history[i] = { ...history[i] };
  save('every message replaced by a copy', [history[0]]);
  history[2] = JSON.parse(JSON.stringify(history[2]));
  history[2].liveTraceEntries[149].text += ' edited in the copy';
  save('a copy with one edit', [history[0], history[2]]);
  history.push({ ...history[2], liveTraceEntries: trace(130, 'same id') });
  save('two messages with the same identity', [history[0], history[3]]);
  save('...are both kept', [history[0]]);
  history.pop();
  save('and dropped again', [history[0]]);
  history.push({ role: 'user', content: 'next', timestamp: 4 });
  save('message appended', [history[0], history[3]]);
  history.splice(1, 1);
  save('message removed', [history[0], history[2]]);
  assert.equal(getSessionSnapshotStatus().messages, 1, 'a removed message is not kept');
  history.reverse();
  save('order changed', [history[0], history[2]]);
  shell.title = 'Renamed';
  save('only the title changed', [history[0], history[2]]);
  history.length = 0;
  save('emptied', []);
  assert.deepEqual(getSessionSnapshotStatus(), { sessions: 0, messages: 0, bytes: 0 });
  forgetSessionSnapshot('bytes');
}

async function checkSessions(): Promise<void> {
  const api = await import('./session');
  const file = (id: string) => path.join(api.getSessionStorageDirectory(), `${id}.json`);
  const read = (id: string) => JSON.parse(fs.readFileSync(file(id), 'utf8'));
  const id = 'long_chat';
  const session = api.getSession(id);
  const secret = `sk-ant-${'a1B2'.repeat(8)}`;
  for (let i = 0; i < 40; i++) {
    session.history.push({
      role: i % 2 ? 'assistant' : 'user', content: `message ${i} ${i === 5 ? secret : ''}`, timestamp: i + 1, messageId: `m${i}`,
      liveTraceEntries: trace(320, `t${i}`), processEntries: trace(40, `p${i}`).map((row) => ({ ...row, content: row.text })),
    } as any);
  }
  api.saveSession(id);

  // The first save builds everything, so it has to give way as it goes.
  let turns = 0;
  let saving = true;
  const others = (async () => { while (saving) { turns++; await new Promise((r) => setImmediate(r)); } })();
  await api.flushPendingSessionWrites();
  saving = false;
  await others;
  assert.ok(turns > 5, `other work must run during a long background save (ran ${turns} times)`);
  let stored = read(id);
  assert.equal(stored.history.length, 40);
  assert.equal(stored.history[3].liveTraceEntries.length, 300, 'the persisted trace limit still applies');
  assert.ok(!fs.readFileSync(file(id), 'utf8').includes(secret), 'secrets are still removed');

  // An in-place edit of an old message reaches the file through both paths.
  (session.history[7] as any).liveTraceEntries[310].text = 'edited later';
  assert.ok(api.flushSession(id));
  stored = read(id);
  assert.equal(stored.history[7].liveTraceEntries.at(-10).text, 'edited later');
  (session.history[8] as any).processEntries[1].content = `now with ${secret}`;
  api.saveSession(id);
  await api.flushPendingSessionWrites();
  stored = read(id);
  assert.equal(stored.history[8].processEntries[1].content, 'now with [REDACTED]');
  assert.equal(api.getSessionCacheStatus().estimateStale, false, 'the save also weighed the session');

  // A flush during a background save wins, and the older save does not replace it.
  forgetSessionSnapshot(id);
  api.saveSession(id);
  let older = api.flushPendingSessionWrites();
  await new Promise((r) => setImmediate(r));
  api.addMessage(id, { role: 'user', content: 'sent while saving', timestamp: Date.now() });
  assert.ok(api.flushSession(id));
  await older;
  assert.equal(read(id).history.at(-1).content, 'sent while saving');

  // Deleting a chat while it is being saved must not bring it back.
  forgetSessionSnapshot(id);
  api.saveSession(id);
  older = api.flushPendingSessionWrites();
  await new Promise((r) => setImmediate(r));
  assert.ok(api.deleteSession(id));
  await older;
  assert.equal(fs.existsSync(file(id)), false, 'a deleted chat stays deleted');
  assert.deepEqual(fs.readdirSync(api.getSessionStorageDirectory()).filter((name) => name.endsWith('.tmp')), [], 'no temporary files are left');
  await api.flushPendingChatAuditWrites();
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-snapshot-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  try {
    checkBytes();
    await checkSessions();
    console.log('session snapshot regression: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
