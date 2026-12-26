import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
const load = async path => import('data:text/javascript;base64,' + Buffer.from(transformSync(readFileSync(path, 'utf8'), { loader: 'ts', format: 'esm' }).code).toString('base64'));
const { lookupCall, lookupAnswer } = await load('src/gateway/routes/chat/voice/hybrid.ts');
const { CodexAppServerBridge } = await load('src/gateway/realtime/codex-app-server-bridge.ts');
const { answerLookup, commitSpeech, observeSpeech, stopVerifiedSpeech, submitSpeech } = await load('web-ui/src/voice/chat-work.js');
for (const operation of ['execute','write','push','tool_call','connector_api_request','activate_category']) assert.equal(lookupCall({ operation, query: 'a' }), undefined);
for (const query of ['../data','C:/file','/root','a/.env','a/key.pem','\\server']) assert.equal(lookupCall({ operation:'file', query }), undefined);
assert.deepEqual(lookupCall({ operation:'memory', query:'decision', action:'delete', bypassSurfaceCheck:true }), { action:'call', tool:'memory', args:{ action:'recall', query:'decision', limit:3 } });
const raw = { ok:true, tool:'web_search', result:'[1] Market report\nhttps://example.com/a\nDow futures move higher.' };
const answer = lookupAnswer('web_search', raw);
assert.match(answer.content, /https:\/\/example.com\/a/);
assert.doesNotMatch(answer.speech,/https/);
for (const override of [{ ok:false }, { pending:true }, { result:'unsourced' }, { tool:'memory' }]) assert.equal(lookupAnswer('web_search',{ ...raw,...override }),undefined);
const bridge = new CodexAppServerBridge();
const state = { threadId:'t',ownerSessionId:'chat',managed:true,lookupEnabled:true,events:[],eventWaiters:new Set() };
bridge.sessions.set('b',state);
const emit = (name,params) => bridge.captureRealtimeEvent('thread/realtime/'+name,{threadId:'t',...params});
emit('transcript/delta',{role:'user',delta:'Check Dow'});
for (let i=0;i<2;i++) emit('itemAdded',{item:{type:'handoff_request',input_transcript:'Check Dow'}});
const start = id => bridge.captureRealtimeEvent('turn/started',{threadId:'t',turn:{id}});
start('dow');
bridge.captureDynamicToolRequest(9,{threadId:'t',turnId:'dow',callId:'c',tool:'voice_lookup',arguments:{operation:'search',query:'Dow'}});
emit('transcript/done',{role:'user',text:'Check Dow'});
const done = state.events.filter(e=>e.method.endsWith('/done'));
assert.equal(done.length,1);
const id = `spoken:bridge:t:${done[0].id}`;
assert.equal(bridge.claimLookup('b','other','9',id),undefined);
assert.equal(bridge.claimLookup('b','chat','9','wrong'),undefined);
assert.equal(bridge.claimLookup('b','chat','9',id).transcript,'Check Dow');
assert.equal(bridge.claimLookup('b','chat','9',id),undefined);

const rejected=[];
bridge.write = response => rejected.push(response);
for (const text of ['A','Actually B']) {
  emit('transcript/done',{role:'user',text});
  emit('itemAdded',{item:{type:'handoff_request',input_transcript:text}});
  start(text);
}
const before = state.events.length;
bridge.captureDynamicToolRequest(10,{threadId:'t',turnId:'A',callId:'late',tool:'voice_lookup',arguments:{operation:'search',query:'A'}});
assert.equal(rejected[0].result.success,false);
assert.equal(state.events.length,before);
assert.equal(bridge.pendingDynamicToolRequests.has('10'),false);
emit('transcript/done',{role:'user',text:'Wake up'});
assert.deepEqual(state.events.filter(e=>e.params.managedInput).map(e=>e.params.text),['Check Dow','A','Actually B','Wake up']);
const handoff = text => emit('itemAdded',{item:{type:'handoff_request',input_transcript:text}});
const final = text => emit('transcript/done',{role:'user',text});
emit('transcript/delta',{role:'user',delta:'Look up A'});
handoff('Look up A');
final('Actually B');
handoff('Actually B');
const bEvent = state.events.findLast(e=>e.params.managedInput);
for (const turnId of ['late-A','ambiguous-B']) {
  start(turnId);
  bridge.captureDynamicToolRequest(11,{threadId:'t',turnId,callId:turnId,tool:'voice_lookup',arguments:{operation:'search',query:'A'}});
  assert.equal(bridge.claimLookup('b','chat','11',`spoken:bridge:t:${bEvent.id}`),undefined);
  assert.equal(state.events.some(e=>e.params.requestId==='11'),false);
}
final('Look up A');
assert.deepEqual(state.events.filter(e=>e.params.managedInput).slice(-3).map(e=>e.params.text),['Look up A','Actually B','Look up A']);
handoff('Look up A'); start('fresh');
bridge.captureDynamicToolRequest(12,{threadId:'t',turnId:'fresh',callId:'fresh',tool:'voice_lookup',arguments:{operation:'search',query:'A'}});
assert.equal(bridge.claimLookup('b','chat','12',`spoken:bridge:t:${state.events.findLast(e=>e.params.managedInput).id}`).transcript,'Look up A');
const [desktop, events] = ['agent-session','agent-events'].map(name => readFileSync(`web-ui/src/pages/chat/voice/${name}.js`,'utf8').replace(/^export /gm,''));
const functions = desktop.slice(desktop.indexOf('function ensureRealtimeAgentChatTurn('),desktop.indexOf('function appendRealtimeAgentChatMessage('));
const session = {history:[{role:'user',content:'Check Dow'}]};
const finalize = Function('getChatSessionById','voiceAgentRealtimeTurn','isDesktopVoiceRoomSession','takePendingVoiceAgentProcessEntries','persistDesktopVoiceRoomTranscript','refreshRealtimeAgentChatSurface',functions+';return finalizeRealtimeAgentChatTurn')(()=>session,{},()=>false,()=>[],()=>{},()=>{});
const display='Résumé\n\nhttps://a.example/report\nhttps://b.example/data\n\n```text\nα\nβ\n```';
assert.match(events,/render: text => finalizeRealtimeAgentChatTurn\(sessionId, 'ai', text, \{ verifiedDisplay: true \}\)/);
assert.equal(finalize('chat','ai',display,{verifiedDisplay:true}).content,display);
assert.deepEqual(JSON.parse(JSON.stringify(session.history)).map(m=>m.content),['Check Dow',display]);

assert.equal(bridge.claimLookup('b','chat','9',id),undefined);
const spoken=[], rows=[];
Object.defineProperty(globalThis,'navigator',{ value:{ language:'en-US' }, configurable:true });
globalThis.speechSynthesis={getVoices:()=>[{localService:true,lang:'en-US'}],speak:u=>spoken.push(u.text),cancel:()=>spoken.push('stop')};
globalThis.SpeechSynthesisUtterance=class { constructor(text){this.text=text;} };
const conn={managedVoice:true,transport:'codex_app_server',sessionId:'chat',voicePolicy:new Set(['voice_lookup','send_to_prometheus_chat']),codexBridgeSessionId:'b',dc:{readyState:'open'},audio:{muted:false}};
const event={item_id:id.slice(7)};
commitSpeech(conn,event,'Check Dow');
const options={conn,sessionId:'chat',callId:'9',current:()=>true,request:async body=>({...answer,itemId:body.itemId,elapsed:10,ok:true}),output:()=>{},render:text=>{rows.push(text);return {};}};
await answerLookup(options); await answerLookup(options);
assert.deepEqual(rows,[answer.content]);assert.deepEqual(spoken,[answer.speech]);assert.equal(conn.audio.muted,true);
assert.equal(observeSpeech(conn,{type:'response.audio_transcript.done'}),true);
observeSpeech(conn,{type:'input_audio_buffer.speech_started'});assert.equal(conn.audio.muted,false);assert.equal(spoken.at(-1),'stop');
commitSpeech(conn,{item_id:'next'},'What time is it?');
await answerLookup({...options,request:async body=>{conn.spokenTurn=null;return options.request(body);}});
assert.equal(rows.length,1);
commitSpeech(conn,{item_id:'work'},'Edit my file');
let receive;
submitSpeech({...options,intent:'request',submit:(text,opts)=>{assert.equal(text,'Edit my file');receive=opts.onVoiceEvent;}});
const frame={clientRequestId:'spoken:work',streamId:'s',sessionId:'chat',requestId:'spoken:work',assistantId:'assistant:spoken:work'};
receive({...frame,type:'ui_preflight'});assert.equal(spoken.length,2);
receive({...frame,type:'voice_result',text:'Saved.'});assert.equal(spoken.at(-1),'Saved.');
receive({...frame,type:'done',success:true});
stopVerifiedSpeech(conn);

// Control the browser's two asynchronous edges: voice discovery and playback.
const timers = new Map();
const originalTimers = { setTimeout, clearTimeout };
globalThis.setTimeout = fn => { timers.set(fn, fn); return fn; };
globalThis.clearTimeout = fn => timers.delete(fn);
const expire = () => { assert.equal(timers.size, 1); timers.keys().next().value(); };
try {
  let voices = [], utterances = [], notices = [], receipts = [], rendered = [];
  const local = { lang: 'es-PR', localService: true };
  const remote = { lang: 'en-US', localService: false };
  const synth = globalThis.speechSynthesis = Object.assign(new EventTarget(), {
    getVoices: () => voices, speak: u => utterances.push(u), cancel: () => {},
  });
  const call = {
    sessionId: 'chat', managedVoice: true, transport: 'codex_app_server', codexBridgeSessionId: 'b',
    dc: { readyState: 'open' }, voicePolicy: new Set(['voice_lookup']), audio: { muted: false },
    readbackUnavailable: message => notices.push(message),
  };
  const lookup = async item_id => {
    commitSpeech(call, { item_id }, 'Check Dow');
    await answerLookup({ ...options, conn: call, output: result => receipts.push(result), render: text => { rendered.push(text); return {}; } });
  };
  await lookup('loading');
  assert.deepEqual(receipts, [{ ok: true, displayedInChat: true }]);
  assert.deepEqual(rendered, [answer.content]);
  voices = [remote, local];
  synth.dispatchEvent(new Event('voiceschanged'));
  synth.dispatchEvent(new Event('voiceschanged'));
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].voice, local);
  assert.equal(utterances[0].text, answer.speech);
  utterances[0].onstart(); utterances[0].onend();
  assert.equal(timers.size, 0);
  assert.deepEqual(notices, []);

  voices = [remote];
  await lookup('no-local'); expire();
  assert.match(notices[0], /chat/);
  assert.equal(utterances.length, 1, 'never send the answer to a remote voice');
  assert.equal(call.readback, null);
  assert.equal(call.audio.muted, true, 'do not reveal an alternative provider answer');
  observeSpeech(call, { type: 'conversation.item.input_audio_transcription.completed', managedInput: true, item_id: 'next-final' });
  assert.equal(call.audio.muted, false, 'restore conversation on final-only input');
  await lookup('interrupted');
  observeSpeech(call, { type: 'input_audio_buffer.speech_started' });
  voices = [local];
  synth.dispatchEvent(new Event('voiceschanged'));
  assert.equal(utterances.length, 1);
  assert.equal(timers.size, 0);
  assert.equal(notices.length, 1);

  await lookup('never-started'); expire();
  utterances.at(-1).onerror();
  assert.equal(notices.length, 2, 'late errors cannot double-report');
  await lookup('playback-error'); utterances.at(-1).onerror();
  assert.equal(notices.length, 3);
  synth.speak = () => { throw Error('not allowed'); };
  await lookup('speak-threw');
  assert.equal(notices.length, 4);
  globalThis.speechSynthesis = undefined;
  await lookup('missing-api');
  assert.equal(notices.length, 5);
  assert.equal(timers.size, 0);
  assert.equal(call.verifiedSpeech, null);
  assert.equal(rendered.length, 7);
  assert.equal(receipts.length, rendered.length);
} finally { Object.assign(globalThis, originalTimers); }
console.log('Hybrid voice: scoped reads, V3 order, origin, replay, cancellation and verified delivery passed');
