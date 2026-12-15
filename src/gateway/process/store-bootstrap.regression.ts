import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessRunStore } from './store';

async function main() {
 const root = fs.mkdtempSync(path.join(os.tmpdir(),'bootstrap-'));
 const idx = path.join(root,'run-identity.v1.idx');
 const make = (n:number, sessionId='s') => ({runId:`r${n}`, startedAt:new Date(1700000000000+n).toISOString(),sessionId,codingSessionId:`c${n}`,state:'exited',command:'PRIVATE_COMMAND',outputPreview:'PRIVATE_OUTPUT'} as any);
 const seed = new ProcessRunStore(root);
 const original = fs.promises.readFile;
 let reads=0;
 const boot=async()=>{reads=0;const store=new ProcessRunStore(root);await store.prime();return store;};
 try {
  for(let i=0;i<2100;i++)seed.writeRecord(make(i));
  seed.writeRecord({...make(2),state:'running'});
  fs.promises.readFile=(async (...args:any[])=>{if(String(args[0]).endsWith('.json'))reads++;return (original as any)(...args)}) as any;
  const cold=await boot();assert.equal(cold.residentStats().indexed,2100);
  const warm=await boot(); assert.ok(reads>=500 && reads<600,`warm reads: ${reads}`);
  assert.deepEqual(warm.listRecords(500),cold.listRecords(500));
  assert.equal(warm.listRecordsForSession('c3')[0].runId,'r3');
  assert.ok((warm as any).recordCache.has('r2'));
  const data=fs.readFileSync(idx,'utf8');assert.doesNotMatch(data,/PRIVATE_|"r2"/);
  seed.writeRecord({...make(7,'moved'),startedAt:new Date(1700000002099).toISOString()});seed.writeRecord(make(2100));fs.unlinkSync(seed.recordPath('r5'));
  const next=await boot(); assert.equal(next.listRecords(1)[0].runId,'r2100');assert.equal(next.loadRecord('r5'),null);
  assert.equal(next.listRecordsForSession('moved')[0]?.runId,'r7');
  assert.ok(next.listRecords(3).some(r => r.runId === 'r7'));
  assert.equal(next.listRecordsForSession('c7')[0]?.sessionId,'moved');
  seed.writeRecord({...make(10,'private'),codingSessionId:'other'});
  assert.equal((await boot()).listRecordsForSession('c10').length,0);
  seed.writeRecord(make(2099,'changed'));assert.equal((await boot()).listRecordsForSession('changed')[0]?.runId,'r2099');assert.ok(reads>=2100);
  fs.writeFileSync(idx,'invalid');assert.equal((await boot()).residentStats().indexed,2100);assert.ok(reads>=2100);
  const race=new ProcessRunStore(root);const ready=race.prime();race.writeRecord(make(2000,'live'));await ready;assert.equal(race.listRecordsForSession('live')[0].runId,'r2000');
  console.log('PASS bootstrap, privacy, active writes, changes, missing and corrupt cache');
 } finally {fs.promises.readFile=original;fs.rmSync(root,{recursive:true,force:true});}
}
void main().catch(e=>{console.error(e);process.exitCode=1});
