import assert from 'node:assert/strict';
import { taskTurnRows as renderRows, turnHost } from '../web-ui/src/features/tasks/task-turn-view.js';
import { loadToolActivityFeature } from '../web-ui/src/features/chat/optional/tool-activity-runtime.js';
const {coalesceToolActivityEntries,renderToolActivityEntry}=await loadToolActivityFeature();
function taskTurnRows(rows,phone,markdown,id,live) {
 return renderRows(rows,phone,markdown,id,live,entries=>coalesceToolActivityEntries(entries).map(e=>renderToolActivityEntry(e)).join(''));
}
const rows = [{kind:'request',text:'<img onerror=bad>'},{kind:'tool',text:'Read',call:'a'},{kind:'tool',text:'Read',call:'b'},{kind:'result',text:'ok',call:'b'},{kind:'steer',text:'change'},{kind:'answer',text:'done'}];
for(const phone of [true,false]) {
 const html=taskTurnRows(rows,phone,s=>s);
 assert(!html.includes('<img'));assert(html.includes('&lt;img'));assert(html.includes(phone?'pm-bubble':'msg-body'));
 assert(html.indexOf('change')>html.indexOf('Read'));assert(html.indexOf('done')>html.indexOf('change'));
 assert.equal((html.match(/data-activity-status=/g)||[]).length,2);assert(html.includes('ok'));
 assert.match(html,/data-activity-status="running"[\s\S]*data-activity-status="succeeded"/);
 const journal=taskTurnRows([{kind:'tool',text:'workspace_read'},{kind:'result',text:'Tool completed'},{kind:'tool',text:'workspace_run'},{kind:'error',text:'Tool failed'}],phone,String);
 assert(journal.includes(phone?'pm-trace-drawer':'assistant-trace-drawer'));
 const phases=[];
 const stream=renderRows([{kind:'summary',text:'Checking tests.'},...rows.slice(1,4),{kind:'commentary',text:'Updated tests.'},rows[4],{kind:'progress',text:'Verifying changes.'}],phone,String,'demo',true,(entries,options)=>{
   phases.push([entries.map(e=>e.type),options.streaming]);return 'native timeline';
 });
 assert.deepEqual(phases,[[['reasoning_summary','tool','tool','preamble'],false],[['progress'],true]]);
 assert.match(stream,/native timeline.*change.*native timeline/);assert.doesNotMatch(stream,/turn-summary|Thought summary/);
 assert.match(journal,/Read file[\s\S]*data-activity-status="failed"/);
 assert(!/Tool completed|turn-event|<details/.test(journal));
 const old=taskTurnRows([{kind:'tool',text:'workspace_read',call:'x'},{kind:'error',text:'Tool failed',call:'y'}],phone,String,'task',false);
 assert.match(old,/data-activity-status="unknown"/);assert.match(old,/Tool failed/);assert(!old.includes('Running'));
 const parallel=taskTurnRows([{kind:'tool',text:'workspace_read',call:'a'},{kind:'tool',text:'workspace_read',call:'b'},
   {kind:'result',text:'Tool completed'},{kind:'result',text:'Tool completed'},{kind:'tool',text:'workspace_run',call:'c'}],phone,String);
 assert.deepEqual(Array.from(parallel.matchAll(/data-activity-status="(\w+)"/g),m=>m[1]),['unknown','unknown','running']);

 assert(!turnHost({id:'chat-plan:r',status:'complete',runtimeId:'r'}).includes('textarea'));
 assert(turnHost({id:'chat-plan:r',status:'running',runtimeId:'r'}).includes('textarea'));
 assert(!turnHost({id:'chat-plan:r',status:'running',runtimeId:'wrong'}).includes('textarea'));
}
console.log('PASS turn roles, escaped text, independent paired tools, immutable and stale composer');

import { readFileSync } from 'node:fs';
const read = file => readFileSync(new URL('../'+file,import.meta.url),'utf8');
for (const [page,entry] of [['index','desktop'],['mobile','mobile']]) {
  const html = read(`web-ui/${page}.html`).replace(/<!--[\s\S]*?-->/g,'');
  const links = [...html.matchAll(/<link\b[^>]*\bhref=["']\/?src\/styles\/([^"'?#]+\.css)/gi)].map(m=>m[1]);
  const css = read(`web-ui/src/styles/${entry}-entry.css`).replace(/\/\*[\s\S]*?\*\//g,'');
  const imports = [...css.matchAll(/@import\s+['"]\.\/([^'"]+\.css)['"]/g)].map(m=>m[1]);
  assert(links.includes('chat-results.css')); assert.deepEqual(imports,links,`${entry} production CSS order`);
  if (process.argv.includes('--built')) {
    const built = read(`generated/public-web-ui/${page}.html`);
    const file = built.match(new RegExp(`build/styles/${entry}-[\\w-]+\\.css`))?.[0];
    assert(file); const bundle = read('generated/public-web-ui/'+file);
    for(const selector of ['.turn-compose','.p1-change-log',entry==='mobile'?'.pm-msg.from-user':'.msg.user']) assert(bundle.includes(selector),selector);
  }
  console.log(entry,links.length,'stylesheets in order');
}

const activityTarget = {identity:'b'.repeat(64),action:'resume'};
const paused = {id:'worker',status:'paused',activityTarget};
assert.match(turnHost(paused),/Reply and resume/);
assert(!turnHost({...paused,status:'complete'}).includes('textarea'));
assert(!turnHost({...paused,status:'running'}).includes('textarea'));
assert(!turnHost({...paused,activityTarget:null}).includes('textarea'));
assert.match(turnHost({...paused,status:'running',activityTarget:{...activityTarget,action:'steer'}}),/Message this task/);
console.log('PASS background task composer eligibility');
// Finish on either side of an unconfirmed POST; remount twice on the same task and once elsewhere.
const { mountTurn } = await import('../web-ui/src/features/tasks/task-turn-view.js');
globalThis.window={}; globalThis.document={hidden:false}; globalThis.requestAnimationFrame=fn=>fn();
const phase = () => new Promise(resolve=>setImmediate(resolve));
// #1295 needs one id for each logical background reply, including resume.
const sends = [];
for (const action of ['steer','resume']) {
  const input={value:'',style:{}},button={},thread={contains:()=>false,querySelectorAll:()=>[]};
  const runtime='c'.repeat(64);
  const form={dataset:{runtime,action},querySelector:s=>s==='button'?button:input};
  const host={dataset:{turnId:'worker-'+action,live:'false'},isConnected:true,getClientRects:()=>[{}],querySelector:s=>({'.turn-thread':thread,form})[s] || {}};
  const api=async (url,opts)=>{
    if (!opts.method) return {revision:'rev',rows:[]};
    sends.push({url,opts}); return {success:true};
  };
  mountTurn({querySelector:()=>host},api,x=>x,true); await phase();
  input.value='go';input.oninput();
  const send=()=>form.onsubmit({preventDefault(){}});
  await Promise.all([send(),send()]);
  const {url,opts}=sends.at(-1);
  assert.match(url,/\/turn\/message$/);assert(opts.singleAttempt);
  assert.deepEqual(opts.body.expectedActivity,{action,identity:runtime});
  assert.match(opts.body.clientSendId,/^[A-Za-z0-9_-]{8,128}$/);
  assert.equal(input.value,'');
}
assert.equal(sends.length,2);assert.notEqual(sends[0].opts.body.clientSendId,sends[1].opts.body.clientSendId);
console.log('PASS one clientSendId per background steer or resume');

for (const late of [false,true]) {
  let release, posts=0;
  const api = async (url,opts) => {
    if (!opts.method) return {revision:'rev',rows:[]};
    posts++; assert(opts.singleAttempt); await new Promise(resolve=>{release=resolve});throw Error('API 409: changed');
  };
  const mount = (runtime,id='fixture'+late) => {
    const input={value:'',style:{}},button={},held={},status={},alert={},thread={contains:()=>false,querySelectorAll:()=>[]};
    const form=runtime?{dataset:{runtime,action:'planned'},querySelector:s=>s==='button'?button:input}:null;
    const host={dataset:{turnId:id,live:'false'},isConnected:true,getClientRects:()=>[{}],querySelector:s=>({'[role=status]':status,'[role=alert]':alert,'.turn-held':held,'.turn-thread':thread,'.turn-more':{},form})[s]};
    mountTurn({querySelector:()=>host},api,x=>x,true);
    return {host,input,held,form};
  };
  const a=mount('a'); await phase();a.input.value='draft A';a.input.oninput();
  const sending=a.form.onsubmit({preventDefault(){}});assert.equal(posts,1);
  if(!late){release();await sending;}
  a.host.isConnected=false;const finished=mount(null);
  if(late){release();await sending;}
  assert.match(finished.held.textContent,/draft A/);assert.match(finished.held.textContent,/Turn changed/);
  const b=mount('b');await phase();assert.equal(b.input.value,'');b.input.value='draft B';b.input.oninput();
  const again=mount('b');assert.equal(again.input.value,'draft B');assert.match(again.held.textContent,/draft A/);
  assert(!mount(null,'other').held.textContent);assert.equal(posts,1);
}
console.log('PASS completion before/after conflict, independent drafts across remounts and no cross-task leak');
for (const phone of [false,true]) {
  let sends=0;
  const input={value:'',style:{}},button={},thread={contains:()=>false,querySelectorAll:()=>[]};
  const form={dataset:{runtime:'keys',action:'planned'},querySelector:s=>s==='button'?button:input,requestSubmit:()=>sends++};
  const host={dataset:{turnId:'key-test'+phone,live:'false'},isConnected:true,getClientRects:()=>[{}],querySelector:s=>({'.turn-thread':thread,form})[s]||{}};
  mountTurn({querySelector:()=>host},async()=>({revision:'rev',rows:[]}),x=>x,phone);await phase();input.value='line';input.oninput();
  for(const flags of [{repeat:true},{keyCode:229},{isComposing:true},{shiftKey:true},{altKey:true}])input.onkeydown({key:'Enter',preventDefault(){},...flags});
  assert.equal(sends,0);input.onkeydown({key:'Enter',preventDefault(){}});assert.equal(sends,phone?0:1);
}
