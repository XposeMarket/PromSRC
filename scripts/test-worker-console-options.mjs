import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tsImport } from 'tsx/esm/api';

const dir = new URL('../src/gateway/process/', import.meta.url);
const { backgroundWorkerOptions } = await tsImport(new URL('background-worker-options.ts', dir).href, import.meta.url);
assert.deepEqual(backgroundWorkerOptions, { windowsHide: true });
for (const file of ['runtime-worker-broker.ts', 'model-call-worker-pool.ts']) {
  const source = readFileSync(new URL(file, dir), 'utf8');
  assert.match(source, /fork\(entry,\s*\[\],\s*\{\s*\.\.\.backgroundWorkerOptions\s*,/, file);
}
console.log('Both background worker launchers request hidden Windows consoles.');
