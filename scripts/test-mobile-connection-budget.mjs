import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const api = fs.readFileSync('web-ui/src/mobile/mobile-api.js','utf8');
const functionText = api.slice(api.indexOf('const mobileReads ='),api.indexOf('async function mfetchWithRetry('));
async function run(fetchImpl, opts={}) {
 let clock=0,timers=new Map(),next=0,attempts=0;
 const context={Headers,FormData,AbortController,Error,Event,JSON,Math,Number,String,Date:{now:()=>clock},
 assertSafeChatRequest(){},_assertMobileRequestTarget(){},_mobileRequestToken:()=>'',_buildUrl:x=>x,_isCurrentMobileRequestTarget:()=>true,clearDeviceToken(){},window:{dispatchEvent(){}},
 setTimeout(fn,ms){const id=++next;timers.set(id,{fn,ms});if(ms<1000){clock+=ms;queueMicrotask(()=>{if(timers.delete(id))fn()})}return id},clearTimeout:id=>timers.delete(id),
 fetch:async(...args)=>{attempts++;return fetchImpl({args,timers,advance:ms=>clock+=ms})}};
 vm.createContext(context);vm.runInContext(functionText.replace(/^export /gm,'')+';globalThis.call=mfetch;',context);
 return {promise:context.call('/api/status',{timeoutMs:1000,...opts}),attempts:()=>attempts,timers};
}
let r=await run(({args,timers})=>({ok:true,status:200,text:async()=>{assert.equal(timers.size,1,'body must retain timer');return '{"ok":true}'}}));assert.equal((await r.promise).ok,true);assert.equal(r.timers.size,0);
r=await run(()=>{const e=new Error('timeout');e.name='AbortError';throw e});await assert.rejects(r.promise,/timed out/);assert.equal(r.attempts(),1,'timeouts must not repeat');
r=await run(()=>{throw new Error('network')});await assert.rejects(r.promise,/network/);assert.equal(r.attempts(),2,'one network retry only');
r=await run(({advance})=>{advance(750);return {ok:false,status:503,headers:{get:()=> 'restarting'},text:async()=>'{"code":"GATEWAY_RESTARTING"}'}});await assert.rejects(r.promise,/timed out/);assert.equal(r.attempts(),1,'restart delay cannot grant new deadline');
r=await run(()=>{throw new Error('network')},{method:'POST'});await assert.rejects(r.promise,/network/);assert.equal(r.attempts(),1,'mutations never replay');
const ws=fs.readFileSync('web-ui/src/ws.js','utf8');
let delays=[],events=[],idx=0;const schedule=ws.slice(ws.indexOf('function _wsScheduleReconnect('),ws.indexOf('export function connectWS('));
const ctx={_wsReconnectTimer:null,_wsWaitingForOnline:false,navigator:{onLine:true},Number,Math,Date,wsEventBus:{_dispatch:x=>events.push(x)},_wsNextDelay:()=>[1000,2000,4000][idx++],_wsBackoffIdx:0,setTimeout:(f,ms)=>{delays.push(ms);return 1},clearTimeout(){}};
vm.createContext(ctx);vm.runInContext(schedule+';_wsScheduleReconnect();_wsScheduleReconnect(null);_wsScheduleReconnect(0);',ctx);assert.deepEqual(delays,[1000,2000,0]);
assert.match(ws,/_wsScheduleReconnect\(\);/);assert.doesNotMatch(ws,/_wsScheduleReconnect\(options\.reconnectDelayMs\)/);assert.match(ws,/_wsResumeGraceUntil = now \+ 12000/);
console.log('PASS: body deadline, timeout/no mutation retry, one network retry, shared restart deadline, websocket backoff, resume grace');
// A headers-only response whose body stalls must abort at the same deadline.
r=await run(({args})=>({ok:true,status:200,text:()=>new Promise((resolve,reject)=>args[1].signal.addEventListener('abort',()=>{const e=new Error('body deadline');e.name='AbortError';reject(e)},{once:true}))}));
await new Promise(resolve=>setImmediate(resolve));
for(const timer of r.timers.values())timer.fn();
await assert.rejects(r.promise,/timed out/);assert.equal(r.attempts(),1);assert.equal(r.timers.size,0);
console.log('PASS: stalled response body aborts without replay');

// Exercise the actual backoff with a clock, including a failed retry, background
// throttling and expiry. A short outage must not consume the longer delays.
const retry = { Date: { now: () => clock }, document: { visibilityState: 'visible' } };
let clock = 10;
vm.createContext(retry);
vm.runInContext(ws.slice(ws.indexOf('const _WS_BACKOFF_DELAYS'), ws.indexOf('function _wsClearConnectTimer')), retry);
const delay = () => vm.runInContext('_wsNextDelay()', retry);
vm.runInContext('_wsRecoveryUntil = Date.now() + 3000', retry);
assert.equal(delay(), 1000);
clock += 1000;
assert.equal(delay(), 400);
clock += 400;
assert.equal(delay(), 400);
clock += 1800;
assert.equal(delay(), 2000);
assert.equal(delay(), 4000);
retry.document.visibilityState = 'hidden';
vm.runInContext('_wsResetBackoff(); _wsRecoveryUntil = Date.now() + 3000', retry);
assert.equal(delay(), 1000);
assert.equal(delay(), 2000);
ctx.navigator.onLine = false;
vm.runInContext('_wsScheduleReconnect()',ctx);
assert.equal(ctx._wsWaitingForOnline,true);
assert.equal(events.at(-1).type,'ws:waiting_for_network');

// Drive the production close handler. Initial failures and policy rejections
// must not enable fast retries. A prior open followed by a restart can.
for (const [opened,code,expected] of [[false,1006,2000],[true,1008,2000],[true,1012,400],[true,1006,400]]) {
  const waits=[];
  const socketContext = {
    window:{}, WebSocket:class {}, buildWsUrl:()=> 'ws://fixture',
    document:{visibilityState:'visible'},navigator:{onLine:true},wsEventBus:{_dispatch(){}},
    setTimeout:(fn,ms)=>{waits.push(ms);return 1},clearTimeout(){},
  };
  const source=ws.slice(ws.indexOf('const _WS_BACKOFF_DELAYS'),ws.indexOf('export function ensureWSConnected'));
  vm.runInNewContext(source.replace('export function connectWS','function connectWS'),socketContext);
  const socket=socketContext.connectWS();
  if(opened) socket.onopen();
  socket.onclose({code});
  assert.equal(waits.at(-1),1000);
  socketContext.connectWS({force:true}).onclose({code:1006});
  assert.equal(waits.at(-1),expected);
  if(expected===400) {
    for(let i=0;i<3;i++) assert.equal(socketContext._wsNextDelay(),400);
    assert.equal(socketContext._wsNextDelay(),2000);
  }
}

// A normal flush should win over the fallback. A late flush must not cause a second restart.
const { EventEmitter } = await import('node:events');
const { require: loadTs } = await import('tsx/cjs/api');
const { restartAfterResponse } = loadTs('../src/gateway/routes/restart-response.ts', import.meta.url);
for (const state of ['finished', 'pending', 'stalled']) {
  let starts = 0;
  const res = Object.assign(new EventEmitter(), { writableFinished: state === 'finished' });
  restartAfterResponse(res, () => starts++, state === 'stalled' ? 1 : 1000);
  if (state === 'pending') res.emit('finish');
  assert.equal(starts, 0, 'restart waits until the next turn');
  if (state === 'stalled') await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  res.emit('finish');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  assert.equal(res.listenerCount('finish'), 0);
}
