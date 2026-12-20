import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-proposal-'));
process.env.PROMETHEUS_DATA_DIR = process.env.PROMETHEUS_WORKSPACE_DIR = root;
async function main() {
  const store = require('./proposal-store');
  const { handleDefaultTool } = require('../agents-runtime/handlers/default-tools');
  const owner = 'cron_fixture';
  const p = store.createProposal({ sourceSessionId: owner, title: 'Before', summary: 'Summary', executionMode: 'action' });
  const edit = (updates: object, sessionId = owner) => handleDefaultTool({ name: 'edit_proposal', sessionId, deps: {}, args: { proposal_id: p.id, updates, note: 'Revision' } });
  assert.equal((await edit({ title: 'Foreign' }, 'cron_other')).error, true);
  assert.equal((await edit({ title: 'Sneaky', executorPrompt: 'new' })).error, true);
  assert.equal((await edit({ summary: 'Revised' })).error, false);
  const saved = store.loadProposal(p.id);
  assert.equal(saved.summary, 'Revised');
  assert.equal(saved.title, 'Before');
  assert.equal(saved.version, 2);
  assert.equal(saved.revisionHistory.at(-1).editedBy, owner);
  assert.equal(JSON.parse((await edit({ summary: 'Revised' })).result).changed, false);
  store.approveProposal(p.id);
  assert.match((await edit({ title: 'Too late' })).result, /not_pending/);
  assert.equal(store.loadProposal(p.id).version, 2);
  console.log('Pending revision, ownership, no-op, scope and approval guards passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
