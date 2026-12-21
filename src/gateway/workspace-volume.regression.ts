import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { volumeStatus, guardWorkspaceWrite } from './workspace-volume';
import { normalizeWorkspaceWrapperTool } from './agents-runtime/wrapper-normalizers';
const measure = (available: number, blocks = 1000) => volumeStatus('.', (() => ({ bsize: 1, blocks, bavail: available })) as unknown as typeof fs.statfsSync);
assert.equal(measure(100)?.state, 'normal');
assert.equal(measure(99)?.state, 'low');
assert.equal(measure(29)?.state, 'critical');
assert.equal(measure(0, 0), null);
assert.equal(measure(-1), null);
assert.equal(volumeStatus('.', () => { throw Error('unsupported'); }), null);
assert.deepEqual(normalizeWorkspaceWrapperTool('workspace_safety', {action:'volume_status', path:'ignore'}), {name:'scan_large_files', args:{volume_only:true}});
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-reserve-'));
try {
  const file = path.join(root, 'a');
  fs.writeFileSync(file, '12345');
  assert.throws(() => guardWorkspaceWrite(root, file, 6, () => measure(40)), /Undo/);
  assert.equal(fs.readFileSync(file,'utf8'), '12345');
  guardWorkspaceWrite(root, file, 5, () => measure(40));
  assert.throws(() => guardWorkspaceWrite(root, path.join(root, 'b/c'), 11, () => measure(40)), /Undo/);
  console.log('PASS workspace reserve + agent route', volumeStatus(root));
} finally { fs.rmSync(root, { recursive:true, force:true }); }
