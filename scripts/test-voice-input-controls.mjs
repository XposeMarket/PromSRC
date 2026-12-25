import assert from 'node:assert/strict';
import {createVoiceInput} from '../web-ui/src/voice/voice-input.js';
let raw=null, calls=0,resolve,ended=0,requested;
const storage={getItem:()=>raw,setItem:(k,v)=>{raw=v},removeItem:()=>{raw=null}};
const env={localStorage:storage,navigator:{language:'en-GB',mediaDevices:{getSupportedConstraints:()=>({deviceId:true}),getUserMedia(options){requested=options;calls++;return new Promise(r=>{resolve=r})}}}};
const v=createVoiceInput(env);assert.equal(v.language(),'en-GB');assert.equal(calls,0);
v.save({lang:'es-PR',deviceId:'fake-a'},null);assert.equal(v.language(),'es-PR');assert.throws(()=>v.save({},null));assert.throws(()=>v.save({lang:'bad code !'},raw));
const track={getSettings:()=>({deviceId:'fake-a'}),readyState:'live',stop(){this.readyState='ended';ended++}};
const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
const grab=v.capture({audio:{echoCancellation:true}});assert.equal(calls,1);assert.deepEqual(requested.audio.deviceId,{exact:'fake-a'});assert(requested.audio.echoCancellation);assert(v.busy());
await assert.rejects(v.test(()=>{}),/in use/);resolve(stream);await grab;assert(v.busy());track.stop();assert(!v.busy());
const late=v.test(()=>{});await new Promise(r=>setImmediate(r));v.stopTest();resolve(stream);await late;assert.equal(ended,2);assert.equal(v.busy(),false);
v.save({},raw);assert.equal(raw,null);assert.equal(v.language(),'en-GB');console.log('PASS no automatic permission, input ownership, exact device, language, reset, late grant and busy rejection');

let holders=0, exclusive=false;
env.navigator.locks={async request(name,opts,fn){
  assert.equal(opts.ifAvailable,true);
  const write=opts.mode!=='shared';
  if(exclusive || (write && holders))return fn(null);
  holders++;exclusive=write;
  try{return await fn({name});}finally{holders--;if(write)exclusive=false;}
}};
class Speech extends EventTarget {
  starts=0;
  start(){this.starts++;}
  stop(){this.dispatchEvent(new Event('end'));}
  abort(){this.stop();}
}
const other=createVoiceInput(env), rec=new Speech(), flush=()=>new Promise(r=>setImmediate(r));
const open=v.test(()=>{});await flush();const count=calls;
await assert.rejects(other.capture({audio:true}),/another window/);
await assert.rejects(other.startRecognition(rec),/another window/);
assert.equal(calls,count);assert.equal(rec.starts,0);
v.stopTest();resolve(stream);await open;
for(let cycle=1;cycle<=2;cycle++){
  await other.startRecognition(rec);assert.equal(rec.starts,cycle);
  await assert.rejects(v.test(()=>{}),/another window/);
  rec.stop();await flush();assert(!other.busy());assert.equal(holders,0);
}
const pending=other.startRecognition(rec);rec.abort();await pending;await flush();assert.equal(rec.starts,2);assert.equal(holders,0);
v.save({deviceId:'other-device'},null);const bad=v.capture({audio:true});await flush();resolve(stream);await assert.rejects(bad,/unavailable/);await flush();assert.equal(holders,0);
const {readPageSource}=(await import('./lib/page-source.cjs')).default;
for(const [file,starts,captures] of [['pages/ChatPage',4,5],['pages/SubagentsPage',1,0],['prom-bot-collab',1,0],['prom-bot-collab-hardening',1,0],['mobile/mobile-chat-page-runtime',1,0],['mobile/mobile-teams-pages',1,0],['mobile/mobile-voice-page',1,1],['mobile/mobile-voice-runtime',0,1],['mobile/mobile-voice-realtime-runtime',0,1]]){
  const source=readPageSource(new URL(`../web-ui/src/${file}.js`,import.meta.url));
  assert.equal(source.match(/voiceInput\.startRecognition\(/g)?.length||0,starts,file);
  assert.equal(source.match(/voiceInput\.capture\(/g)?.length||0,captures,file);
  const direct=source.match(/mediaDevices\.getUserMedia\([\s\S]*?\);/g)||[];
  assert.equal(direct.length,file==='mobile/mobile-voice-page'?1:0,file);
  for(const camera of direct){assert.match(camera,/video:/);assert.match(camera,/audio:\s*false/);}
  assert(!/\b(?:rec|recognition|voiceRecognition)\.start\(/.test(source),file);
}
console.log('PASS cross-window exclusion both directions, cancel, restart, wrong input, capture matrix');
