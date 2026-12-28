import './fixture-env';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { Journal, lanes, type Receipt } from './journal';
import { review } from './observe';
import { Coordinator } from './coordinator';
import { loadWorkspaceBootstrap } from '../../config/soul-loader';
import { ensureRecallIndexWarm, searchRecall } from '../memory-index/recall-index';
const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'owner-'));
const file = path.join(tmp, 'USER.md'),
  initial = '# Profile\n## preferences\n- The project name is Maple [2026-01-01] <!-- m:abcde -->\n';
fs.writeFileSync(file, initial);
let index = 0;
const j = new Journal(tmp, 'owner');
const originals = new Map<string, string>();
function coordinator() {
  return new Coordinator(tmp, new Journal(tmp, 'owner'), (e) => originals.get(e.id));
}
const submit = (message: string, r: Partial<Receipt> = {}) => {
  const task = String(++index);
  const id = j.admit({ message, origin: 'owner', turn: task, task, session: 'test', stamp: index })!;
  originals.set(id, message);
  j.finish(id, { offered: [], read: [], errors: [], outcome: 'unknown', ...r });
  review(j, fs.readFileSync(file, 'utf8'), (e) => originals.get(e.id));
  return id;
};
const find = (lane: string) =>
  coordinator()
    .list()
    .find((r) => r.lane === lane && ['open', 'saved'].includes(r.phase))!;
function apply(lane: string, action: 'apply' | 'undo' = 'apply') {
  const c = find(lane);
  return coordinator().decide(c.id, action, c.version);
}
try {
  j.configure('observe', [...lanes]);
  submit('The new project name is Cedar, replace Maple');
  assert.throws(() => apply('memory'));
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
  j.configure('approved', [...lanes]);
  review(j, initial, (e) => originals.get(e.id));
  const c = find('memory');
  assert(c.before.includes('Maple') && c.after.includes('Cedar'));
  fs.appendFileSync(file, 'changed');
  assert.throws(() => coordinator().decide(c.id, 'apply', c.version));
  fs.writeFileSync(file, initial);
  ensureRecallIndexWarm(tmp);
  apply('memory');
  assert(loadWorkspaceBootstrap(tmp).includes('Cedar'));
  assert.equal(find('memory').receipt, 'verified');
  const reload = require('node:child_process').spawnSync(
    process.execPath,
    [...process.execArgv, path.join(__dirname, 'reload-probe' + path.extname(__filename)), 'memory'],
    {
      encoding: 'utf8',
      timeout: 45000,
      env: { ...process.env, PROMETHEUS_DATA_DIR: tmp, PROMETHEUS_WORKSPACE_DIR: tmp },
    },
  );
  assert.equal(reload.status, 0, String(reload.stderr));
  assert.match(reload.stdout, /PASS fresh process/);
  assert(searchRecall(tmp, { query: 'Cedar', sources: ['memory'] }).hits.some((h) => h.snippet.includes('Cedar')));
  assert(!searchRecall(tmp, { query: 'Maple', sources: ['memory'] }).hits.length);
  assert.throws(() => coordinator().decide(c.id, 'apply', c.version));
  assert.equal(find('memory').benefit, 'no_opportunity');
  apply('memory', 'undo');
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
  submit('Use Celsius');
  apply('memory');
  assert(loadWorkspaceBootstrap(tmp).includes('Celsius'));
  apply('memory', 'undo');
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
  const event = submit('I prefer metric units for distance.');
  const pending = find('memory');
  j.revoke('test');
  assert.throws(() => coordinator().decide(pending.id, 'apply', pending.version));
  assert(!j.view().events.some((e) => e.id === event));
  submit('Export report', { errors: ['create_proposal'], outcome: 'failed' });
  submit('Try again', { errors: ['create_proposal'], outcome: 'failed' });
  assert.equal(coordinator().list().length, 1);
  apply('workflow');
  const w = coordinator().list()[0];
  assert.equal(w.phase, 'pending');
  assert(w.effect);
  assert.equal(w.benefit, 'no_opportunity');
  coordinator().decide(w.id, 'resolve', w.version);
  assert.equal(coordinator().list()[0].phase, 'resolved');
  assert(!coordinator().list()[0].canApply);
  assert(!fs.existsSync(path.join(tmp, 'proposals')));
  console.log(
    'PASS shadow refused, exact approval, stale/replayed/revoked refused, canonical prompt + recall after restart, undo, pending local feedback',
  );
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* open native sqlite on Windows */
  }
}
