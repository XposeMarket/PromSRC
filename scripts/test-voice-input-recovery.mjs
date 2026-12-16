// Recovery paths for the shared voice input owner (PR #1289 desk repair):
// unknown stored fields, explicit reset, pre-grant cancel, missing end, pre-grant test stop,
// stale device reselection, unavailable Web Locks and busy messages.
import assert from 'node:assert/strict';
import {createVoiceInput} from '../web-ui/src/voice/voice-input.js';
const KEY='pm_voice_input_prefs_v1';
const flush=async()=>{for(let i=0;i<4;i++)await new Promise(r=>setImmediate(r));};
function makeLocks(){
  // Grants asynchronously like the real Web Locks API, so a stop can land before the grant.
  const s={holders:0,exclusive:false};
  s.request=async(name,opts,fn)=>{
    assert.equal(opts.ifAvailable,true);
    await new Promise(r=>setImmediate(r));
    const write=opts.mode!=='shared';
    if(s.exclusive || (write && s.holders))return fn(null);
    s.holders++;s.exclusive=write;
    try{return await fn({name});}finally{s.holders--;if(write)s.exclusive=false;}
  };
  return s;
}
function makeStream(id=''){
  const t={readyState:'live',getSettings:()=>({deviceId:id}),stop(){this.readyState='ended';}};
  return {t,getTracks:()=>[t],getAudioTracks:()=>[t]};
}
function makeEnv({raw=null,locks}={}){
  const store={raw},gum=[],timers=[];
  const env={
    localStorage:{getItem:k=>{assert.equal(k,KEY);return store.raw;},setItem:(k,v)=>{store.raw=v;},removeItem:()=>{store.raw=null;}},
    navigator:{language:'en-US',locks,mediaDevices:{getSupportedConstraints:()=>({deviceId:true}),getUserMedia(options){
      return new Promise((resolve,reject)=>gum.push({options,resolve,reject}));
    }}},
    document:{hidden:false},
    setTimeout(fn,ms){timers.push({fn,ms,live:true});return timers.length;},
    clearTimeout(id){if(timers[id-1])timers[id-1].live=false;},
  };
  return {env,store,gum,timers};
}
class Speech extends EventTarget{starts=0;start(){this.starts++;}stop(){this.dispatchEvent(new Event('end'));}abort(){this.stop();}}
class SilentSpeech extends Speech{stop(){this.stopped=(this.stopped||0)+1;}abort(){this.stop();}}

// 1. Unknown stored fields are preserved, not rejected.
{
  const {env,store,gum}=makeEnv({raw:JSON.stringify({v:1,values:{speed:1}})});
  const v=createVoiceInput(env);
  assert.deepEqual(v.read().values,{speed:1});
  assert.equal(v.device(),'');
  const grab=v.capture({audio:true});await flush();
  assert.equal(gum.length,1,'capture proceeds with an unknown stored field');
  assert.equal(gum[0].options.audio,true);
  gum[0].resolve(makeStream());(await grab).t.stop();
  v.save({...v.read().values,lang:'es-PR'},store.raw);
  assert.deepEqual(JSON.parse(store.raw).values,{speed:1,lang:'es-PR'});
  const {speed}=v.read().values;v.save({speed},store.raw);
  assert.deepEqual(JSON.parse(store.raw),{v:1,values:{speed:1}},'clearing known fields keeps unknown ones');
  assert.throws(()=>v.save({speed:1,lang:'bad code !'},store.raw),/Invalid/);
  const polluted=createVoiceInput(makeEnv({raw:'{"v":1,"values":{"__proto__":{"x":1},"speed":2}}'}).env).read().values;
  assert.equal(Object.getPrototypeOf(polluted),Object.prototype);assert.equal(polluted.x,undefined);assert.equal(polluted.speed,2);
  console.log('PASS unknown fields preserved through read, capture and save');
}

// 2. Unreadable record: capture fails closed (no device substitution); explicit guarded reset.
{
  const raw='{"v":1,"values":{"deviceId":""}}';
  const {env,store,gum}=makeEnv({raw});
  const v=createVoiceInput(env);
  assert.throws(()=>v.read(),/Invalid/);
  await assert.rejects(v.capture({audio:true}),/Reset them in Voice settings/);
  assert.equal(gum.length,0,'no default microphone is substituted');
  assert.equal(v.busy(),false);
  assert.equal(v.language(),'en-US');
  assert.equal(v.stored(),raw);
  assert.throws(()=>v.reset('{"v":1,"values":{}}'),/changed/);
  const rec=new Speech();assert.equal(await v.startRecognition(rec),true);
  assert.throws(()=>v.reset(raw),/Stop voice/);assert.equal(store.raw,raw);
  rec.stop();assert.equal(v.busy(),false);
  v.reset(raw);assert.equal(store.raw,null);assert.deepEqual(v.read().values,{});
  console.log('PASS unreadable choices fail closed and reset only by explicit compare-and-clear');
}

// 3. Stop or abort before the Web Lock grant is terminal: end is delivered, nothing starts, lock released.
for(const how of ['stop','abort']){
  const locks=makeLocks();const {env}=makeEnv({locks});const v=createVoiceInput(env);
  const rec=new Speech();let ended=0;rec.addEventListener('end',()=>ended++);
  const p=v.startRecognition(rec);rec[how]();
  assert.equal(await p,false);
  assert.equal(rec.starts,0);assert.equal(ended,1,`${how} before grant delivers end`);
  assert.equal(v.busy(),false);await flush();assert.equal(locks.holders,0);
  assert.equal(Object.hasOwn(rec,'stop')||Object.hasOwn(rec,'abort'),false);
  assert.equal(await v.startRecognition(rec),true);assert.equal(rec.starts,1);rec.stop();await flush();
  assert.equal(v.busy(),false);assert.equal(locks.holders,0);
}
{
  const locks=makeLocks();const {env}=makeEnv({locks});const v=createVoiceInput(env);
  const rec=new Speech();let ended=0;rec.addEventListener('end',()=>ended++);
  const p=v.startRecognition(rec);env.document.hidden=true;
  await assert.rejects(p,e=>e.name==='AbortError'&&/hidden/.test(e.message));
  assert.equal(rec.starts,0);assert.equal(v.busy(),false);await flush();assert.equal(locks.holders,0);
  console.log('PASS cancel before grant is terminal (stop, abort, hidden)');
}

// 4. Missing end after stop: ownership released by the fallback, stale cycles cannot clear a newer one.
{
  const locks=makeLocks();const {env,timers}=makeEnv({locks});const v=createVoiceInput(env);
  const rec=new SilentSpeech();
  assert.equal(await v.startRecognition(rec),true);assert.equal(locks.holders,1);
  rec.stop();assert.equal(rec.stopped,1);assert.equal(v.busy(),true);
  const fallback=timers.filter(t=>t.live&&t.ms===3000);assert.equal(fallback.length,1);
  fallback[0].fn();await flush();
  assert.equal(v.busy(),false,'missing end does not hold the microphone forever');assert.equal(locks.holders,0);
  assert.equal(Object.hasOwn(rec,'stop'),false);
  assert.equal(await v.startRecognition(rec),true);assert.equal(v.busy(),true);
  // A real end after the fallback clears only the cycle that owns it.
  fallback[0].fn();assert.equal(v.busy(),true);rec.dispatchEvent(new Event('end'));
  assert.equal(v.busy(),false);
  assert.equal(await v.startRecognition(rec),true);fallback[0].fn();
  assert.equal(v.busy(),true,'a stale fallback cannot release a newer cycle');
  rec.dispatchEvent(new Event('end'));assert.equal(v.busy(),false);await flush();assert.equal(locks.holders,0);
  const real=new Speech();assert.equal(await v.startRecognition(real),true);real.stop();
  assert.equal(timers.filter(t=>t.live&&t.ms===3000).length,0,'a normal end cancels the fallback');
  console.log('PASS missing end fallback, stale cycle isolation');
}

// Exercise the actual mobile stop handler against an engine that omits end.
{
  const {readFileSync}=await import('node:fs');
  const page=readFileSync('web-ui/src/mobile/mobile-voice-page.js','utf8');
  const start=page.indexOf('    if (activeRec) {',page.indexOf('const activeRec = rec;'));
  assert.ok(start>0);
  const stop=new Function('activeRec','current','_submitBrowserTranscriptSoon','_setOrbState','_setStatus',`let rec=activeRec; ${page.slice(start,page.indexOf('\n  }',start))}`);
  for(const signal of ['stop','error']){
    const {env,timers}=makeEnv({});const v=createVoiceInput(env);const rec=new SilentSpeech();
    rec.addEventListener('end',()=>rec.onend?.());let scheduled=0;
    await v.startRecognition(rec);
    if(signal==='stop')stop(rec,rec,()=>scheduled++,()=>{},()=>{});
    else rec.dispatchEvent(new Event('error'));
    timers.filter(t=>t.live).forEach(t=>t.fn());
    assert.equal(v.busy(),false);assert.equal(scheduled,signal==='stop'?1:0);
    const next=new SilentSpeech();await v.startRecognition(next);
    rec.dispatchEvent(new Event('end'));assert.equal(scheduled,signal==='stop'?1:0);assert.equal(v.busy(),true);
    next.dispatchEvent(new Event('end'));
  }
}

// 5. Stopping the test while permission is pending releases the exclusive reservation at once.
{
  const locks=makeLocks();const {env,gum}=makeEnv({locks});const v=createVoiceInput(env);const other=createVoiceInput(env);
  let done=0;const t=v.test(()=>{},()=>done++,'');await flush();
  assert.equal(gum.length,1);assert.equal(locks.exclusive,true);
  v.stopTest();assert.equal(done,1);await flush();
  assert.equal(v.busy(),false);assert.equal(locks.holders,0,'exclusive lock released before the grant');
  await t;
  const same=v.capture({audio:true});const cross=other.capture({audio:true});await flush();
  assert.equal(gum.length,3,'same-window and other-window capture proceed');
  const late=makeStream();gum[0].resolve(late);await flush();
  assert.equal(late.t.readyState,'ended','late test grant is discarded');
  gum[1].resolve(makeStream());gum[2].resolve(makeStream());
  (await same).t.stop();(await cross).t.stop();
  console.log('PASS pre-grant test stop releases the reservation and discards the late grant');
}

// 6. Stale saved input: no silent fallback, clean state, reselecting the default works.
{
  const locks=makeLocks();const {env,store,gum}=makeEnv({locks,raw:JSON.stringify({v:1,values:{deviceId:'gone'}})});
  const v=createVoiceInput(env);
  for(const name of ['OverconstrainedError','NotFoundError']){
    const c=v.capture({audio:true});await flush();
    assert.deepEqual(gum.at(-1).options.audio.deviceId,{exact:'gone'});
    gum.at(-1).reject(Object.assign(Error(name),{name}));
    await assert.rejects(c,e=>e.name===name);
    const before=gum.length;await flush();assert.equal(gum.length,before,'no retry on another microphone');
    assert.equal(v.busy(),false);assert.equal(locks.holders,0);
    const t=v.test(()=>{},()=>{},'gone');await flush();
    gum.at(-1).reject(Object.assign(Error(name),{name}));
    await assert.rejects(t,e=>e.name===name);
    assert.equal(v.busy(),false);await flush();assert.equal(locks.holders,0);
  }
  v.save({},store.raw);
  const c=v.capture({audio:true});await flush();
  assert.equal(gum.at(-1).options.audio,true,'reselected system default');
  gum.at(-1).resolve(makeStream());(await c).t.stop();
  console.log('PASS stale input reselection');
}

// 7. Web Locks unavailable or failing.
{
  const {env,gum}=makeEnv();const v=createVoiceInput(env);
  const c=v.capture({audio:true});await flush();gum[0].resolve(makeStream());const s=await c;assert.equal(v.busy(),true);s.t.stop();assert.equal(v.busy(),false);
  const rec=new Speech();assert.equal(await v.startRecognition(rec),true);rec.stop();assert.equal(v.busy(),false);
  const t=v.test(()=>{},()=>{},'');await flush();v.stopTest();gum[1].resolve(makeStream());await t;assert.equal(v.busy(),false);
  const failing={request:async()=>{throw Object.assign(Error('locks blocked'),{name:'SecurityError'});}};
  const f=createVoiceInput(makeEnv({locks:failing}).env);
  await assert.rejects(f.capture({audio:true}),/locks blocked/);assert.equal(f.busy(),false);
  await assert.rejects(f.startRecognition(new Speech()),/locks blocked/);assert.equal(f.busy(),false);
  await assert.rejects(f.test(()=>{},()=>{},''),/locks blocked/);assert.equal(f.busy(),false);
  console.log('PASS without Web Locks and with failing Web Locks');
}

// 8. Busy messages.
{
  const locks=makeLocks();const {env,gum,timers}=makeEnv({locks});const v=createVoiceInput(env);
  const c=v.capture({audio:true});
  await assert.rejects(v.test(()=>{},()=>{},''),/in use\. Stop voice or dictation first/);
  await flush();gum[0].resolve(makeStream());const s=await c;
  await assert.rejects(v.test(()=>{},()=>{},''),/in use/);s.t.stop();
  // The shared reservation is released by the 250 ms ended-track poll.
  for(const x of timers)if(x.live&&x.ms===250){x.live=false;x.fn();}
  await flush();assert.equal(locks.holders,0);
  const t=v.test(()=>{},()=>{},'');await flush();
  await assert.rejects(v.capture({audio:true}),/Stop the microphone test first/);
  await assert.rejects(v.startRecognition(new Speech()),/Stop the microphone test first/);
  v.stopTest();await t;assert.equal(v.busy(),false);
  console.log('PASS busy messages');
}
