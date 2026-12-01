import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAutoRecallContext, closeRecallIndex, drainRecallIndex, getRecallDb, searchRecall, scoreRecallBody } from './recall-index';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-eligibility-'));
try {
  fs.mkdirSync(path.join(root, 'audit/chats/transcripts'), { recursive: true });
  drainRecallIndex(root);
  const db = getRecallDb(root);
  const add = db.prepare('INSERT INTO recall_fts(body,title,source,session_id,role,ts,path) VALUES (?,?,?,?,?,?,?)');
  const day = Date.parse('2026-03-14T12:00:00Z');
  const record = (text: string, source: string, session: string, ts: number) => add.run(text, 'fixture', source, session, 'user', ts, 'fixture/' + session);
  for (let i = 0; i < 100; i++) record('violet metronome', 'transcript', 'current', day + i);
  record('a longer but eligible saved violet metronome note from last week', 'note', 'elsewhere', day - 86_400_000);
  for (const scope of [{ sources: ['note' as const] }, { excludeSessionId: 'current' }, { dateTo: '2026-03-13T23:59:59.999Z' }]) {
    const hit = searchRecall(root, { query: 'violet metronome', limit: 1, ...scope });
    assert.equal(hit.hits[0]?.sessionId, 'elsewhere', 'eligible record must survive SQL candidate cap: ' + JSON.stringify(scope));
  }
  record('turquoise semaphore review', 'transcript', 'background_bg_123', day);
  assert.equal(buildAutoRecallContext(root, 'turquoise semaphore review').text, '', 'do not automatically inject a worker assignment');
  assert.equal(searchRecall(root, { query: 'turquoise semaphore review' }).hits[0]?.sessionId, 'background_bg_123', 'manual lookup can inspect worker evidence');
  record('turquoise semaphore review', 'transcript', 'interactive', day);
  const auto = buildAutoRecallContext(root, 'turquoise semaphore review');
  assert.match(auto.text, /interactive/);
  assert.doesNotMatch(auto.text, /background_bg_/);
  assert.ok(auto.retrieval?.candidates.some(c => c.selected && c.reason === 'injected'));
  const traceTerms = new Set<string>();
  const overlapping = ['paint', 'painting', 'cabinet'];
  const body = 'paintings on the cabinet';
  assert.deepEqual(scoreRecallBody(body, overlapping, traceTerms), scoreRecallBody(body, overlapping));
  assert.deepEqual([...traceTerms], overlapping.filter(t => scoreRecallBody(body, [t]).matched));
  console.log('recall eligibility regression passed');
} finally { closeRecallIndex(root); fs.rmSync(root, { recursive: true, force: true }); }
