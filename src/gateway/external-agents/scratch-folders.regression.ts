import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import { isPickableAgentFolder } from './scratch-folders';

const yes = () => true;
const ws = path.resolve(os.homedir(), 'prom-ws-fixture');
const project = path.resolve(os.homedir(), 'code', 'my-app');

assert.equal(isPickableAgentFolder(project, { workspacePath: ws, exists: yes }), true, 'real project folder stays');
assert.equal(isPickableAgentFolder(path.join(os.tmpdir(), 'prom-real-codex-x'), { workspacePath: ws, exists: yes }), false, 'OS temp hidden');
assert.equal(isPickableAgentFolder(os.tmpdir(), { workspacePath: ws, exists: yes }), false, 'temp root hidden');
assert.equal(isPickableAgentFolder(path.join(ws, 'temp', 'npc-brain-probe-a'), { workspacePath: ws, exists: yes }), false, 'workspace scratch hidden');
assert.equal(isPickableAgentFolder(path.join(ws, 'projects', 'site'), { workspacePath: ws, exists: yes }), true, 'other workspace folders stay');
assert.equal(isPickableAgentFolder(path.join(ws, 'temperature'), { workspacePath: ws, exists: yes }), true, 'prefix match is not a parent match');
assert.equal(isPickableAgentFolder(project, { workspacePath: ws, exists: () => false }), false, 'missing folder hidden');
assert.equal(isPickableAgentFolder('relative/dir', { exists: yes }), false, 'relative path rejected');
assert.equal(isPickableAgentFolder('', { exists: yes }), false, 'empty rejected');
const codexDocs = path.resolve(os.homedir(), 'Documents', 'Codex');
assert.equal(isPickableAgentFolder(path.join(codexDocs, '2026-08-01', 'new-chat'), { exists: yes }), false, 'Codex per-chat folder hidden');
assert.equal(isPickableAgentFolder(path.join(codexDocs, 'my-app'), { exists: yes }), true, 'a real project beside them stays');
assert.equal(isPickableAgentFolder(path.join(ws, 'scratch', 'bench', 'run-1'), { workspacePath: ws, exists: yes }), false, 'workspace scratch hidden at any depth');
assert.equal(isPickableAgentFolder(path.join(os.homedir(), 'code', 'scratch'), { workspacePath: ws, exists: yes }), true, 'a scratch folder outside the workspace is the user\'s own');
assert.equal(isPickableAgentFolder(path.join(codexDocs, '2026-08-01', 'kept'), { linked: true, exists: yes }), true, 'a linked folder always stays');
console.log('scratch-folders regression: ok');
