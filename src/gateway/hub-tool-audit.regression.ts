import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readToolAudit } from './hub-tool-audit';
async function test() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-audit-')), file = path.join(dir,'events');
  const row = (t:number) => JSON.stringify({ timestamp:new Date(t).toISOString(), actionType:'tool_call', sessionId:'a', toolName:'read', policyTier:'read' })+'\n';
  const read = () => readToolAudit(file, 1, 3);
  try {
    assert.equal((await read()).count, 0);
    await fs.writeFile(file, row(0) + 'bad\n' + row(2).repeat(20000) + row(3));
    let ticks = 0; const interval = setInterval(() => ticks++, 0);
    const [a,b] = await Promise.all([read(), read()]).finally(() => clearInterval(interval));
    assert.ok(ticks > 0, 'cold scan must let timers run'); assert.equal(a, b); assert.equal(await read(), a);
    assert.equal(a.count,20000); assert.equal(a.reads,a.count); assert.equal(a.sessions,1); assert.equal(a.tools.get('read')?.count,a.count);
    await fs.appendFile(file,row(1)); assert.equal((await read()).count,20001);
    await fs.rename(file,file+'.old'); await fs.writeFile(file,row(2)); assert.equal((await read()).count,1);
    await fs.truncate(file); assert.equal((await read()).count,0);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
}
test().then(() => console.log('Tool audit responsiveness/cache checks passed')).catch(e => { console.error(e); process.exitCode=1; });
