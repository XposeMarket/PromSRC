import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResourceStore, drainRegistryWrites } from './resource-store';
import { recoveryHooks } from './registry-commit';

const [, script, mode, root] = process.argv;
const pending = /^\.registry-pending-[a-f0-9-]{36}$/;
function run(role: string, dir: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', script, role, dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
}
async function main() {
  if (!mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-order-'));
    try {
      run('writer', dir);
      const parts = fs.readdirSync(dir).filter(n => pending.test(n)).map(n => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))).sort((a,b) => a.at-b.at);
      const links = parts.flatMap(p => p.changes.links).filter(l => l.threadId === 't39');
      run('peer', dir);
      const reg = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
      assert.deepEqual(fs.readdirSync(dir).filter(n => n.startsWith('.registry-pending-')), [], 'no orphan, conflict or invalid files');
      assert.deepEqual(links.map(l => !!l.detachedAt), [false, true], 'exit saved base then detach');
      for (let i=0; i<40; i++) {
        const rows = reg.links.filter((l:any) => l.threadId === `t${i}`);
        assert.equal(rows.length, 1); assert.equal(!!rows[0].detachedAt, i===39);
        assert.ok(reg.resources.some((r:any) => r.id === rows[0].resourceId));
      }
      assert.equal(reg.resources.length, 41);
      console.log('PASS: partial rename, blocked retry, peer replay, failed drain and ordered exit recovery');
    } finally { fs.rmSync(dir, {recursive:true, force:true}); }
    return;
  }
  const store = createResourceStore({rootDir:root, workspacePath:root});
  if (mode === 'peer') { store.flushSync(); return; }
  store.registerArtifact('seed', {id:'seed', title:'seed'}); store.flushSync();
  recoveryHooks.limit = 24 * 1024;
  for(let i=0;i<40;i++) store.registerArtifact(`t${i}`, {id:`t${i}`, title:`chunk row ${i}`});
  const rename = fs.renameSync;
  let missing = '', count = 0, blocked = true;
  fs.renameSync = (from,to) => {
    const name = path.basename(String(to));
    if (pending.test(name) && ++count === 2) missing = name;
    if (name === 'registry.json' || (blocked && name === missing)) throw Object.assign(Error('blocked rename'), {code:'EIO'});
    rename(from,to);
  };
  const copy = () => (store as any).keepRecoveryCopy();
  assert.throws(copy, /blocked rename/); assert.ok(missing);
  const first = fs.readdirSync(root).filter(n => pending.test(n)); assert.equal(first.length,1);
  const row = store.debugState().links.find(l => l.threadId === 't39')!;
  store.detach('t39', row.resourceId);
  let failed = false;
  try { copy(); } catch (e:any) { assert.equal(e.code,'EIO'); failed = true; }
  const visible = fs.readdirSync(root).filter(n => pending.test(n));
  run('peer', root);
  await assert.rejects(drainRegistryWrites(), /commit and recovery write failed/);
  blocked = false; // Only the recovery path works during the real exit hook.
  assert.deepEqual(visible, first, 'peer must not see detach before its base'); assert.ok(failed);
  assert.ok(!fs.readdirSync(root).some(n => /conflict|invalid/.test(n)));
  process.exit(0);
}
void main().catch(error => { console.error(error); process.exitCode=1; });
