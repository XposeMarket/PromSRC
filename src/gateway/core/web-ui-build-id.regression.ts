// Regression: GET /api/web-ui/build reports the same id the service worker
// carries, and it changes when the served web UI changes (a pull). The desktop
// app (no service worker) reloads on that change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SW_BUILD_SENTINEL, resolveWebUiBuildId, stampServiceWorkerSource } from './web-ui-build-id';
import { readPageSource } from '../../../scripts/lib/page-source.cjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-build-id-'));
try {
  fs.mkdirSync(path.join(root, 'src', 'pages'), { recursive: true });
  const workerPath = path.join(root, 'service-worker.js');
  fs.writeFileSync(workerPath, `${SW_BUILD_SENTINEL}\nself.addEventListener('fetch', () => {});\n`);
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html>\n');
  const page = path.join(root, 'src', 'pages', 'ChatPage.js');
  fs.writeFileSync(page, 'export const v = 1;\n');

  let now = 1_000_000;
  const first = resolveWebUiBuildId(root, now);
  assert.match(first, /^src-[0-9a-f]{16}$/, 'source checkouts report a live source digest');
  assert.equal(resolveWebUiBuildId(root, now += 60_000), first, 'unchanged sources keep their id');

  fs.writeFileSync(page, 'export const v = 22;\n');
  const second = resolveWebUiBuildId(root, now += 60_000);
  assert.notEqual(second, first, 'a source change (pull) changes the id');

  const added = path.join(root, 'src', 'pages', 'NewPage.js');
  fs.writeFileSync(added, 'export {};\n');
  const third = resolveWebUiBuildId(root, now += 60_000);
  assert.notEqual(third, second, 'a new source file changes the id');

  // The worker route stamps this digest, so mobile and desktop see one id.
  const stamped = stampServiceWorkerSource(readPageSource(workerPath), third);
  assert.match(stamped, new RegExp(`const ASSET_BUILD_ID = '${third}';`));

  // Production build: the worker already carries its content digest.
  fs.writeFileSync(workerPath, "const ASSET_BUILD_ID = '0123456789abcdef';\nconst VERSION = 'x';\n");
  assert.equal(resolveWebUiBuildId(root, now += 60_000), '0123456789abcdef', 'a stamped worker reports its own id');

  // No worker at all still yields a usable id.
  fs.rmSync(workerPath);
  assert.match(resolveWebUiBuildId(root, now += 60_000), /^src-[0-9a-f]{16}$/);

  console.log('PASS web UI build id: source digest tracks edits/new files, matches the stamped worker, production id read from the worker');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
