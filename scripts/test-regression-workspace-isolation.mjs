// Commands started by the gateway inherit the user's real workspace path, so a chat test that
// only moves the data folder writes fake chats into the user's own audit journal. Run the ones
// that did with an inherited workspace, and check that they leave it alone.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TESTS = ['boot-without-model', 'goal-empty-recovery', 'main-chat-goal-continuity', 'session-flush-dirty-only'];

const results = await Promise.all(TESTS.map(async (name) => {
  const inherited = fs.mkdtempSync(path.join(os.tmpdir(), 'inherited-workspace-'));
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', `src/gateway/${name}.regression.ts`], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PROMETHEUS_WORKSPACE_DIR: inherited } });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const written = fs.readdirSync(inherited, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  fs.rmSync(inherited, { recursive: true, force: true, maxRetries: 5 });
  return { name, code, written, output };
}));
for (const { name, code, written, output } of results) {
  assert.equal(code, 0, `${name} failed:\n${output.slice(-2000)}`);
  assert.deepEqual(written, [], `${name} wrote into the workspace it inherited`);
}
console.log(`PASS: ${TESTS.length} chat regressions leave an inherited workspace alone`);
