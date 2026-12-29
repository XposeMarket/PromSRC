import assert from 'node:assert/strict';
import { normalizeWorkspaceWrapperTool } from './wrapper-normalizers';

for (const [action, depth, entries] of [['tree', 2, 180], ['list', 1, 250]] as const) {
  const normalize = (limits: Record<string, number | boolean>) =>
    normalizeWorkspaceWrapperTool('workspace_read', { action, path: '.', ...limits }, process.cwd())?.args;
  assert.deepEqual(normalize({}), { path: '.', max_depth: depth, max_entries: entries });
  for (const map of [false, true]) {
    assert.deepEqual(normalize({ map }), { path: '.', map, max_depth: depth, max_entries: entries });
  }
  assert.deepEqual(normalize({ max_entries: 3 }), { path: '.', max_depth: depth, max_entries: 3 });
  assert.deepEqual(normalize({ max_depth: 5 }), { path: '.', max_depth: 5, max_entries: entries });
}
console.log('Workspace directory listing limits passed');
