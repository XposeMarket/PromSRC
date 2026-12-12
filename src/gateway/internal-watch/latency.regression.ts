import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-idle-'));
for (const key of ['PROMETHEUS_DATA_DIR', 'PROMETHEUS_WORKSPACE_DIR', 'PROMETHEUS_APP_DATA_DIR', 'USERPROFILE', 'HOME', 'APPDATA']) process.env[key] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');
async function main() {
  const config = (await import('../../config/config')).getConfig();
  config.getConfigDir = config.getWorkspacePath = () => root;
  const api = await import('./internal-watch-store');
  const { InternalWatchRunner } = await import('./internal-watch-runner');
  const meter = await import('../routes/chat/context-window');
  const runner = new InternalWatchRunner({ runInteractiveTurn: async () => { throw Error('unexpected turn'); }, broadcast() {} });
  const make = (i: number) => api.createInternalWatch({ id: `w${i}`, origin: {sessionId:'test'}, target: {type:'file', config:{path:`missing${i}`}}, onMatch:'observe', initialObservation:{exists:false,path:`missing${i}`} });
  const watches = Array.from({length:6}, (_,i) => make(i));
  const file = path.join(root,'internal-watch','watches.json');
  const raw = JSON.parse(fs.readFileSync(file,'utf8'));
  const [legacy, healthy] = raw.watches;
  delete legacy.updatedAt;
  raw.watches.unshift(null);
  fs.writeFileSync(file, JSON.stringify(raw));
  const checkedAt = new Date().toISOString();
  await api.persistIdleChecks(api.getActiveInternalWatches(), checkedAt);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).watches;
  assert.ok(!saved.includes(null));
  for (const { id } of [legacy, healthy]) {
    const watch = saved.find((w: { id: string }) => w.id === id);
    assert.equal(watch?.lastCheckedAt, checkedAt);
    assert.equal(watch?.updatedAt, checkedAt);
  }
  raw.watches = saved;
  for (let i=0;i<202;i++) raw.watches.push({...raw.watches[0], id:`done${i}`, status:'cancelled', onMatch:'x'.repeat(2000)});
  fs.writeFileSync(file,JSON.stringify(raw,null,2));
  const sync = fs.writeFileSync, write = fs.promises.writeFile;
  let direct=0, staged=0, action='normal';
  fs.writeFileSync = ((p:any,...rest:any[]) => {
    if (String(p).startsWith(file)) direct++;
    return (sync as any)(p,...rest);
  }) as typeof sync;
  fs.promises.writeFile = async (p,...rest) => {
    if (!String(p).startsWith(file)) return write(p,...rest);
    staged++;
    await write(p,...rest);
    if (action === 'race') { api.cancelInternalWatch(watches[0].id); make(99); }
    if (action === 'fail') throw Error('simulated write failure');
  };
  try {
    const samples: number[][] = [];
    for(let pass=0;pass<5;pass++) {
    direct=staged=0;
    let start=performance.now();
    for (const w of watches) api.updateInternalWatch(w.id,{lastCheckedAt:new Date().toISOString(),lastObservation:w.lastObservation});
    const old=performance.now()-start;
    assert.equal(direct,6); direct=0;
    await new Promise(r=>setTimeout(r,5));
    start=performance.now(); await (runner as any).tick();
    samples.push([old,performance.now()-start].map(Math.round));
    assert.equal(direct,0); assert.equal(staged,1);
    assert.equal(new Set(api.getActiveInternalWatches().map(w=>w.lastCheckedAt)).size,1);
    }
    console.log('Six idle watches [prior update loop ms, new complete tick ms]',samples);
    action='race';
    const stamp = () => new Date(Date.now()+2000).toISOString();
    await Promise.all([1,2].map(() => api.persistIdleChecks(api.getActiveInternalWatches(),stamp())));
    assert.equal(staged,2); assert.ok(!api.getActiveInternalWatches().some(w=>w.id==='w0'));
    assert.ok(api.getActiveInternalWatches().some(w=>w.id==='w99'));
    action='fail'; const before=fs.readFileSync(file,'utf8');
    await assert.rejects(api.persistIdleChecks(api.getActiveInternalWatches(),stamp()),/simulated/);
    assert.equal(fs.readFileSync(file,'utf8'),before);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(f=>f.includes('.tmp-')),[]);
    action='normal';await api.persistIdleChecks(api.getActiveInternalWatches(),stamp());assert.equal(staged,4);
  } finally { fs.writeFileSync=sync;fs.promises.writeFile=write; }
  const profile={tokenizer:'openai',contextWindowTokens:128000};
  const sessionId='meter_test';
  const get = (lastCall:any, historyMessages:number) => meter.buildContextWindowCurrentState({sessionId,profile,currentInputTokens:1,messageTokens:1,recentToolTokens:0,historyMessages,inputBudgetTokens:100000,compactionTriggerTokens:80000,storedThread:{},modelUsage:{lastCall}}).rows;
  const row=(rows:any[],id:string)=>rows.find(r=>r.id===id).tokens;
  const fallback=get({},0);
  assert.equal(row(fallback,'system_tools'),meter.estimateCurrentSystemToolSchemaTokens(sessionId,profile));
  assert.equal(row(fallback,'system_prompt'),meter.estimateCurrentSystemPromptTokens(sessionId,profile));
  const observed=get({estimatedToolSchemaTokens:423,estimatedSystemPromptTokens:1678},1);
  assert.equal(row(observed,'system_tools'),423);assert.equal(row(observed,'system_prompt')+row(observed,'skills'),1678);
  console.log('PASS idle batch, collision, failure, retry and context fallback/recorded totals');
}
main().then(()=>{fs.rmSync(root,{recursive:true,force:true});process.exit(0)},e=>{console.error(e);process.exit(1)});
