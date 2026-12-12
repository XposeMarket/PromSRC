import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-policy-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = root;
const { resolveAgentToolFilter } = require('./agent-tool-policy') as typeof import('./agent-tool-policy');
const cwd = process.cwd();
try {
  process.chdir(root);
  const folder = path.join(root, '.prometheus/subagents/fixture');
  fs.mkdirSync(folder, {recursive:true});
  const file = path.join(folder, 'config.json');
  assert.equal(resolveAgentToolFilter(undefined), undefined);
  assert.throws(() => resolveAgentToolFilter('fixture'), /policy/);
  for (const raw of ['{', 'null', '[]', '{"allowed_tools":"read"}', '{"allowed_tools":[" "]}', '{"allowed_tools":[null]}']) {
    fs.writeFileSync(file, raw);
    assert.throws(() => resolveAgentToolFilter('fixture'), /policy/);
  }
  fs.writeFileSync(file, JSON.stringify({allowed_tools:['read','read']}));
  assert.deepEqual(resolveAgentToolFilter('fixture'), ['read']);
  fs.writeFileSync(file, JSON.stringify({allowed_tools:[]}));
  assert.equal(resolveAgentToolFilter('fixture'), undefined);
  console.log('Agent policy: unavailable, malformed, restricted and default cases passed');
} finally { process.chdir(cwd); fs.rmSync(root,{recursive:true,force:true}); }
