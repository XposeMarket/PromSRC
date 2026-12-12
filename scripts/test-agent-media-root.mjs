import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import 'tsx/cjs';
const { backgroundMedia } = createRequire(import.meta.url)('../src/gateway/tasks/background-media.ts');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-media-'));
try {
  const cwd = path.join(root, 'projects', 'game');
  fs.mkdirSync(path.join(cwd, 'captures'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'captures', 'tower.png'), 'image');
  const link = '![Tower](captures/tower.png)';
  const expected = '![Tower](projects/game/captures/tower.png)';
  const fix = s => backgroundMedia(s, cwd, root);
  assert.equal(fix(link), expected);
  assert.equal(fix(expected), expected);
  assert.equal(fix(link.replace('/', '\\')), expected);
  for (const s of ['![x](../tower.png)', '![x](/captures/tower.png)', '![x](https://example.org/tower.png)', '![x](missing.png)', '`'+link+'`', '```md\n'+link+'\n```']) assert.equal(fix(s), s);
  assert.equal(backgroundMedia(link, cwd, path.join(root,'another')), link);
  const special = path.join(root, 'game#2');
  fs.mkdirSync(special);
  for (const name of ['a.png', 'my shot.png', 'x).png']) fs.writeFileSync(path.join(special, name), 'image');
  const repair = s => backgroundMedia(s, special, root);
  assert.equal(repair('![x](a.png "a title")'), '![x](game%232/a.png "a title")');
  assert.equal(repair('![a `b` c](a.png "t `y`")'), '![a `b` c](game%232/a.png "t `y`")');
  const escaped = 'see \\` then `' + link + '`';
  assert.equal(fix(escaped + ' ' + link), escaped + ' ' + expected);
  const spans = '`a\\` then `' + link + '`';
  assert.equal(fix(spans + ' ' + link), spans + ' ' + expected, 'backslash does not escape a code-span closer');
  const malformed = '!['.repeat(100 * 1024);
  let worst = 0;
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const result = fix(malformed);
    worst = Math.max(worst, performance.now() - start);
    assert.equal(result, malformed);
  }
  assert.ok(worst < 150, `200 KiB malformed input took ${worst.toFixed(1)} ms`);
  const oversized = link + ' '.repeat(256 * 1024);
  assert.equal(fix(oversized), oversized);
  assert.equal(repair('![x](my shot.png)'), '![x](game%232/my%20shot.png)');
  const quoted = '> ```md\n> ' + link + '\n> ```\n';
  assert.equal(fix(quoted + link), quoted + expected);
  const nestedMarker = '> ~~~\n> > ~~~\n> ' + link + '\n> ~~~\n';
  assert.equal(fix(nestedMarker + link), nestedMarker + expected, 'deeper quote marker is fence content');
  for (const dest of ['<my shot.png>', 'my%20shot.png']) assert.equal(repair(`![x](${dest})`), '![x](game%232/my%20shot.png)');
  assert.equal(repair('![x](<x).png>)'), '![x](game%232/x%29.png)');
  for (const dest of ['%2E%2E/game%232/a.png', '%2Fa.png', 'bad%ZZ.png']) assert.equal(repair(`![x](${dest})`), `![x](${dest})`);
  for (const code of ['before ``one\n`two ' + link + '\nend``', `~~~md\n~~~~ not a closer\n${link}\n~~~~  `]) {
    for (const newline of ['\n', '\r\n']) {
      const literal = code.replaceAll('\n', newline) + newline;
      assert.equal(fix(literal + link), literal + expected);
    }
  }
  const missing = Array.from({ length: 33 }, (_, i) => `![x](missing${i}.png)\n`).join('');
  assert.equal(fix(missing + link), missing + expected);
  fs.mkdirSync(path.join(root,'captures'));
  fs.writeFileSync(path.join(root,'captures','tower.png'), 'existing');
  assert.equal(fix(link), link);
  console.log('Background media root regression passed');
} finally { fs.rmSync(root, {recursive:true,force:true}); }
