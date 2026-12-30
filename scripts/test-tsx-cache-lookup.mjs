// tsx keeps one compiled copy of every file it runs in a folder all checkouts share. Up to 4.21 every start
// listed that whole folder and searched the list for every import: with 200,000 entries, 1.5 s for an empty file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsx-lookup-'));
try {
  const log = path.join(dir, 'listed');
  const hook = path.join(dir, 'hook.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs');
for (const [api, name] of [[fs, 'readdirSync'], [fs, 'readdir'], [fs, 'opendir'], [fs, 'opendirSync'], [fs.promises, 'readdir'], [fs.promises, 'opendir']]) {
  const real = api[name];
  api[name] = function (target, ...rest) {
    if (/^tsx-/.test(require('node:path').basename(String(target)))) fs.appendFileSync(${JSON.stringify(log)}, name + '\\n');
    return real.call(this, target, ...rest);
  };
}`);
  fs.writeFileSync(path.join(dir, 'part.ts'), 'export const answer: number = 42;\n');
  fs.writeFileSync(path.join(dir, 'main.ts'), "import { answer } from './part';\nconsole.log(answer);\n");
  const run = () => spawnSync(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(dir, 'main.ts')], {
    encoding: 'utf8', env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, TSX_DISABLE_CACHE: '', NODE_OPTIONS: `--require "${hook.replaceAll('\\', '/')}"` },
  });
  const first = run();
  assert.deepEqual([first.status, first.stdout.trim()], [0, '42'], first.stderr);
  // tsx also makes a tsx-<user> folder for its own messages, so look for compiled files, not for a name.
  const folders = fs.readdirSync(dir).filter((name) => name.startsWith('tsx-'));
  const compiled = folders.flatMap((name) => fs.readdirSync(path.join(dir, name))).filter((name) => /^\d+-[0-9a-f]{40}$/.test(name));
  assert.ok(compiled.length >= 2, 'the compiled files are cached');
  fs.rmSync(log, { force: true }); // the first writer of the day may clear out old entries
  const second = run();
  assert.deepEqual([second.status, second.stdout.trim()], [0, '42'], second.stderr);
  assert.ok(!fs.existsSync(log), 'a start with a warm cache must not list the cache folder');
  console.log('tsx finds cached files without listing the cache folder');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
