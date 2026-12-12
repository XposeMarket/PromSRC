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
  fs.mkdirSync(path.join(root,'captures'));
  fs.writeFileSync(path.join(root,'captures','tower.png'), 'existing');
  assert.equal(fix(link), link);
  console.log('Background media root regression passed');
} finally { fs.rmSync(root, {recursive:true,force:true}); }
