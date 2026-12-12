import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-policy-'));
process.env.PROMETHEUS_APP_DATA_DIR = root;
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
  for (const id of [' ', '..', '../fixture', 'x\\fixture', 'constructor']) assert.throws(() => resolveAgentToolFilter(id), /policy/);
  assert.deepEqual(resolveAgentToolFilter('reader_only'), ['read_file', 'list_files']);
  for (const profile of ['file_editor','researcher','shell_runner']) assert.ok(resolveAgentToolFilter(profile)?.length);
  const manager = require('../../config/config').getConfig();
  const original = manager.getConfig;
  const own = path.join(root, 'registered');
  const registered = path.join(own, 'config.json');
  fs.mkdirSync(own);
  try {
    manager.getConfig = () => ({ workspace:{path:root}, agents:[
      {id:'fixture', workspace:own, subagentType:'dynamic'},
      {id:'static', workspace:path.join(root,'static'), allowed_tools:['read_file']},
      {id:'normal', workspace:path.join(root,'normal')},
    ] });
    assert.equal(resolveAgentToolFilter('normal'), undefined);
    assert.deepEqual(resolveAgentToolFilter('static'), ['read_file']);
    // A stale unrestricted fallback exists in .prometheus/subagents/fixture.
    assert.throws(() => resolveAgentToolFilter('fixture'), /policy/);
    for (const raw of ['{}','{','{"allowed_tools":null}','{"allowed_tools":[false]}']) {
      fs.writeFileSync(registered, raw);
      assert.throws(() => resolveAgentToolFilter('fixture'), /policy/);
    }
    fs.writeFileSync(registered, '{"allowed_tools":[" read_file "]}');
    assert.deepEqual(resolveAgentToolFilter('fixture'), ['read_file']);
    fs.writeFileSync(registered, '{"allowed_tools":[]}');
    assert.equal(resolveAgentToolFilter('fixture'), undefined);
    manager.getConfig = () => { throw Error('private detail'); };
    assert.throws(() => resolveAgentToolFilter('fixture'), /^Error: Cannot load tool policy for agent fixture\./);
  } finally { manager.getConfig = original; }
  console.log('Agent policy: unavailable, malformed, dynamic, static, legacy and default cases passed');
} finally { process.chdir(cwd); fs.rmSync(root,{recursive:true,force:true}); }
