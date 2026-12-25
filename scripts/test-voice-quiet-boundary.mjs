import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPageSource } from './lib/page-source.cjs';
const read = path => readPageSource('web-ui/src/' + path);
const {observeSpeech} = await import('data:text/javascript;base64,'+Buffer.from(read('voice/chat-work.js')).toString('base64'));
const {wakeRemainder} = await import('data:text/javascript;base64,'+Buffer.from(read('voice/quiet-wake.js')).toString('base64'));
for (const [input,phrase,result] of [['I promise','Prom',null],['impromptu','prom',null],['Hey, PROM!','prom',''],['private words. Hey Prom, Find NQ!','hey prom','Find NQ!'],['cafe\u0301: sí','Café','sí'],['hello','','' || null],['Prom, wait time for a train','Prom','wait time for a train'],['Prom, hold on','Prom','hold on'],['Prom, stop talking','Prom','stop talking'],['Prom, cancel the task','Prom','cancel the task']]) assert.equal(wakeRemainder(input,phrase),result);
const desktop=read('pages/ChatPage.js'),mobile=read('mobile/mobile-voice-realtime-runtime.js');
function extract(source,name,indent='') {
 const pos=source.indexOf('function '+name+'('); assert.ok(pos>=0,name);
 return source.slice(pos,source.indexOf('\n'+indent+'}',pos)+indent.length+2);
}
for(const phone of [false,true]) {
 const quiet={active:true,wakePhrase:'Prom',wakeNormalized:'prom'};
 const calls=[]; const conn={dc:{readyState:'open',send:s=>calls.push(JSON.parse(s).type)}};
 const noop=()=>{}, wake=()=>{quiet.active=false};
 const ctx={wakeRemainder,voiceAgentRealtimeQuiet:quiet,voiceAgentRealtimeConnection:conn,__pmRealtimeAgent:{quiet,conn},showToast:noop,pmToast:noop,deactivateRealtimeAgentQuietMode:wake,_deactivateMobileRealtimeAgentQuietMode:wake,sendRealtimeAgentCreateResponseFlag:noop,cancelVoiceAgentRealtimeResponseForDispatch:noop,_isMobileCodexV3RealtimeConnection:()=>false,_sendMobileRealtimeAgentCreateResponseFlag:noop,_cancelMobileRealtimeAgentResponseForDispatch:noop};
 const fn=vm.runInNewContext('('+extract(phone?mobile:desktop,phone?'_handleMobileRealtimeAgentQuietTranscript':'handleRealtimeAgentQuietTranscript',phone?'  ':'')+')',ctx);
 assert.equal(fn('I promise'),true); assert.ok(quiet.active); assert.equal(fn('Hey Prom!'),true); assert.ok(!quiet.active); assert.deepEqual(calls,[]);
 quiet.active=true; assert.equal(fn('Prom, check my calendar'),false); assert.deepEqual(calls,['response.create']);
}
const sent=[];const handler=vm.runInNewContext('(async '+extract(desktop,'handleVoiceAgentRealtimeEvent')+')',{window:{},observeSpeech,voiceAgentRealtimeConnection:{},voiceAgentRealtimeQuiet:{active:true},voiceAgentRealtimeFunctionCallBuffers:new Map(),clearDesktopVoiceOrbToolActive(){},sendVoiceAgentRealtimeFunctionOutput:(id,data,opts)=>sent.push([id,JSON.parse(data).suppressed,opts.createResponse])});
for(const type of ['response.function_call_arguments.delta','response.function_call_arguments.done']) await handler({type,call_id:'id',name:'web_search'},'chat');
assert.deepEqual(sent,[['id',true,false]]);
const completion=mobile.slice(mobile.indexOf('if (_handleMobileRealtimeAgentQuietTranscript(transcript)'));
assert.ok(completion.includes('await _routeMobileVoiceRoomTranscript(transcript'));
console.log('Voice quiet boundary passed: desktop events, both wake handlers, room ordering, full-word fixtures');

for (const phone of [false, true]) {
  const source = phone ? mobile : desktop;
  const indent = phone ? '  ' : '';
  const quiet = { active: true }, conn = {}, turn = { lastUserTranscript: '' }, outputs = [];
  const reply = (id, message) => outputs.push([id, message]);
  const context = vm.createContext({ window: {}, observeSpeech, voiceAgentRealtimeConnection: conn, voiceAgentRealtimeQuiet: quiet, voiceAgentRealtimeTurn: turn,
    __pmRealtimeAgent: { quiet, conn, turn }, _mobileRealtimeAgentEffectiveSessionId: id => id, _voiceDebug() {},
    sendCodexV3HandoffOutput: reply, _sendMobileCodexV3HandoffOutput: reply });
  const handoff = phone ? '_handleMobileCodexV3HandoffRequest' : 'handleCodexV3HandoffRequest';
  const handle = phone ? '_handleMobileRealtimeAgentEvent' : 'handleVoiceAgentRealtimeEvent';
  vm.runInContext('async ' + extract(source, handoff, indent), context);
  const receive = vm.runInContext('(async ' + extract(source, handle, indent) + ')', context);
  for (const kind of ['created', 'done', 'completed']) await receive({ type: `conversation.item.${kind}`, item: { role: 'user', transcript: 'private' } }, 'chat');
  assert.equal(turn.lastUserTranscript, '');
  for (let i = 0; i < 2; i++) await receive({ type: 'handoff_request', handoff_id: 'h1', active_transcript: 'private' }, 'chat');
  assert.deepEqual(outputs, [['h1', 'Suppressed in quiet mode. Stay silent.']]);
  conn.transport = 'codex_app_server';
  await receive({ type: 'handoff_request', handoff_id: 'server-owned' }, 'chat');
  assert.equal(outputs.length, 1);
}
