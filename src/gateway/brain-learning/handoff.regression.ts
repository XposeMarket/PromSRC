import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-check-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = root;
const { Coordinator }: typeof import('./coordinator') = require('./coordinator');
const { Journal, lanes }: typeof import('./journal') = require('./journal');
const { extractReceipt }: typeof import('./intake') = require('./intake');
const { review }: typeof import('./observe') = require('./observe');
const journal = new Journal(root, 'one');
const originals = new Map<string, string>();
const svc = new Coordinator(root, journal, (e) => originals.get(e.id));
try {
  journal.configure('approved', [...lanes]);
  const task = 'owner-task';
  const message = 'Report a bug in export';
  const id = journal.admit({ session: task, turn: task, origin: 'owner', task, stamp: 22, message })!;
  originals.set(id, message);
  assert.equal(path.resolve(require('../../config/config').getConfig().getWorkspacePath()), root);
  const store = require('../proposals/proposal-store');
  const proposal = store.createProposal({
    sourceSessionId: task,
    sourceAgentId: task,
    title: 'Fixture: check a local report',
    summary: 'Disposable test',
    details: 'Investigate the missing output locally.',
    priority: 'low',
    type: 'general',
    affectedFiles: [],
    requiresBuild: false,
  }).id;
  assert.equal(store.loadProposal(proposal).status, 'pending');
  const result = `Proposal created: ${proposal}\nTitle: PRIVATE TITLE`;
  journal.finish(id, extractReceipt([{ name: 'write_proposal', result }], [], true));
  review(journal, '', svc.resolve);
  assert.equal(svc.list()[0].linked?.id, proposal);
  assert.equal(svc.list()[0].linked?.status, 'pending');
  assert.equal(fs.readdirSync(path.join(root, 'proposals', 'pending')).length, 1);
  const file = path.join(root, 'proposals', 'pending', proposal + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const put = (sourceSessionId: string, status: string) =>
    fs.writeFileSync(
      file,
      JSON.stringify({
        id: proposal,
        status,
        sourceSessionId,
        sourceAgentId: sourceSessionId,
        title: 'PRIVATE TITLE',
      }),
    );
  put('wrong-session', 'pending');
  const unlinked = svc.list()[0];
  assert(!JSON.stringify(unlinked).includes(proposal));
  put(task, 'pending');
  const linked = svc.list()[0];
  assert.equal(linked.linked?.id, proposal);
  assert.equal(linked.canApply, false);
  assert.throws(() => svc.decide(linked.id, 'apply', unlinked.version));
  fs.mkdirSync(path.join(root, 'proposals', 'archive'), { recursive: true });
  put(task, 'executed');
  fs.renameSync(file, path.join(root, 'proposals', 'archive', proposal + '.json'));
  const next = svc.list()[0];
  assert.equal(next.linked?.status, 'executed');
  assert.equal(next.benefit, 'no_opportunity');
  assert(!JSON.stringify(next).includes('PRIVATE TITLE'));
  assert(!fs.readFileSync(journal.file, 'utf8').includes('PRIVATE TITLE'));
  svc.decide(next.id, 'resolve', next.version);
  assert.equal(svc.list()[0].phase, 'resolved');
  assert.equal(svc.list()[0].benefit, 'no_opportunity');
  assert.throws(() => svc.decide(next.id, 'apply', next.version));
  review(journal, '', svc.resolve);
  assert.equal(svc.list().length, 1);
  journal.revoke(task);
  assert(!svc.list().length);
  assert(!extractReceipt([{ name: 'write_proposal', result, error: true }], [], true).proposal);
  assert(!extractReceipt([{ name: 'workspace_run', result }], [], true).proposal);
  console.log(
    'PASS proposal receipt bound to source session and canonical status; duplicate blocked; no title or invented execution proof',
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
