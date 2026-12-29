// Run only in a fresh child of the disposable conformance tests.
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { Journal } from './journal';
const root = process.env.PROMETHEUS_WORKSPACE_DIR!;
assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
assert.equal(process.env.PROMETHEUS_DATA_DIR, root);
assert(/^(owner|curator-bench)-[\w-]+$/.test(path.basename(root)));
const state = new Journal(root, 'owner').view();
assert.equal(state.operations.length, 1);
assert.equal(state.operations[0].state, 'verified');
if (process.argv[2] === 'memory') {
  const prompt = require('../prompt-context').loadFullMemoryProfile(root, 'USER.md');
  const recall = require('../memory-index/recall-index').searchRecall;
  assert(prompt.includes('Cedar') && !prompt.includes('Maple'));
  assert(recall(root, { query: 'Cedar', sources: ['memory'] }).hits.length);
  assert(!recall(root, { query: 'Maple', sources: ['memory'] }).hits.length);
} else {
  assert.equal(process.argv[2], 'skills');
  const manager = new (require('../skills-runtime/skills-manager').SkillsManager)(root);
  manager.scanSkills();
  const context = (q: string) => manager.buildTurnContext(q, { sessionId: 'later', executionMode: 'interactive' });
  assert(context('invoice export for July').includes('invoice-workflow'));
  assert(context('billing archive').includes('invoice-workflow'));
  assert(!context('garden watering schedule').includes('invoice-workflow'));
}
console.log('PASS fresh process');
