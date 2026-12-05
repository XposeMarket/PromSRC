import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectCommands } from './workspace-session';

const plainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-test-scripts-'));
try {
  const writeScripts = (scripts: Record<string, string>) =>
    fs.writeFileSync(path.join(plainRoot, 'package.json'), JSON.stringify({ scripts }));
  writeScripts({ 'test:smoke': 'example', 'test:ci': 'example', 'test:bad;name': 'example' });
  assert.deepEqual(detectCommands(plainRoot, 'npm').testCommands, ['npm run test:ci', 'npm run test:smoke']);
  writeScripts({ 'test:ci': 'example', test: 'example' });
  assert.equal(detectCommands(plainRoot, 'yarn').testCommand, 'yarn test');
} finally {
  fs.rmSync(plainRoot, { recursive: true, force: true });
}
