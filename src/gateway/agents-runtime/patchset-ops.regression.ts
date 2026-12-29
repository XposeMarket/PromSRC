import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A patchset with an operation it cannot run used to apply the edits around it, leaving half the work done.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchset-ops-'));
process.env.PROMETHEUS_DATA_DIR = path.join(root, 'data');

process.exitCode = 1; // until the last line is reached: an unanswered approval would otherwise end this quietly

async function main(): Promise<void> {
  const { DEV_SOURCE_PATCHSET_OPS, WORKSPACE_PATCHSET_OPS, unusablePatchsetOps } = require('./patchset-ops') as typeof import('./patchset-ops');
  const { executeTool } = require('./subagent-executor') as typeof import('./subagent-executor');
  const { getApprovalQueue } = require('../verification-flow') as typeof import('../verification-flow');
  // Deleting asks the owner first. This is the owner saying yes.
  const owner = setInterval(() => { for (const card of getApprovalQueue().listPending()) getApprovalQueue().resolve(card.id, true, 'test'); }, 20);
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const at = (name: string): string => path.join(workspace, name);
  fs.writeFileSync(at('a.txt'), 'one\n');
  fs.writeFileSync(at('old.txt'), 'old\n');
  const run = (edits: any[]): Promise<any> => executeTool('apply_workspace_patchset', { edits }, workspace, {} as any, 'patchset-ops');

  const refused = await run([
    { filename: 'a.txt', op: 'find_replace', find: 'one', replace: 'two' },
    { filename: 'old.txt', op: 'delete_file' },
  ]);
  assert.equal(refused.error, true);
  assert.match(refused.result, /^No files changed: edits\[1\] \(old\.txt\) uses unsupported op "delete_file"/);
  assert.match(refused.result, /supports: find_replace, .*rename_file/);
  assert.match(refused.result, /call each as its own action/);
  assert.equal(fs.readFileSync(at('a.txt'), 'utf8'), 'one\n', 'an edit before the bad one was applied');
  assert.ok(fs.existsSync(at('old.txt')));

  const missing = await run([{ filename: 'a.txt', op: 'find_replace', find: 'one', replace: 'two' }, { filename: 'old.txt' }]);
  assert.match(missing.result, /^No files changed: edits\[1\] \(old\.txt\) has no op/);
  assert.equal(fs.readFileSync(at('a.txt'), 'utf8'), 'one\n');

  // Every listed operation runs, aliases included.
  const done = await run([
    { filename: 'a.txt', op: 'replace', find: 'one', replace: 'two' },
    { filename: 'a.txt', op: 'insert', after_line: 1, content: 'three' },
    { filename: 'a.txt', op: 'replace_lines', start_line: 2, end_line: 2, new_content: 'four' },
    { filename: 'a.txt', op: 'delete_lines', start_line: 2, end_line: 2 },
    { filename: 'b.txt', op: 'create', content: 'b\n' },
    { filename: 'b.txt', op: 'write', content: 'c\n' },
    { filename: 'old.txt', op: 'rename', new_path: 'new.txt' },
  ]);
  assert.equal(done.error, false, done.result);
  assert.equal(fs.readFileSync(at('a.txt'), 'utf8').trim(), 'two');
  assert.ok(fs.existsSync(at('new.txt')));

  // The published lists and the executor cannot drift apart.
  const source = fs.readFileSync(path.join(__dirname, '../tools/defs/file-web-memory.ts'), 'utf8');
  const published = (tool: string): string[] => {
    const list = source.slice(source.indexOf(`name: '${tool}'`)).match(/op: \{ type: 'string', enum: \[([^\]]+)\]/)?.[1] || '';
    return list.split(',').map((item) => item.trim().replace(/'/g, '')).sort();
  };
  assert.deepEqual(published('apply_workspace_patchset'), [...WORKSPACE_PATCHSET_OPS].sort());
  assert.deepEqual(published('apply_dev_source_patchset'), [...DEV_SOURCE_PATCHSET_OPS].sort());
  assert.match(unusablePatchsetOps([{ file: 'src/a.ts', op: 'delete_file' }], DEV_SOURCE_PATCHSET_OPS), /edits\[0\] \(src\/a\.ts\)/);
  assert.equal(unusablePatchsetOps([{ file: 'src/a.ts', op: 'delete_exact' }], DEV_SOURCE_PATCHSET_OPS), '');
  clearInterval(owner);
  process.exitCode = 0;
  console.log('patchset operations regression: ok');
}

main().catch((error) => { console.error(error); process.exit(1); }).finally(() => fs.rmSync(root, { recursive: true, force: true }));
