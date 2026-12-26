import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { readPageSource } from './lib/page-source.cjs';
const load = async (path, loader) => import('data:text/javascript;base64,' + Buffer.from(transformSync(readPageSource(path), { loader, format: 'esm' }).code).toString('base64'));
const { bridgeItem, clearMilestones, commitSpeech, observeSpeech, queueMilestone, submitSpeech, voicePolicy } = await load('web-ui/src/voice/chat-work.js', 'js');
const { voiceResult, channelControls, channelTools } = await load('src/gateway/routes/chat/voice/chat-work.ts', 'ts');
assert.equal(channelControls.has('voice_ops'), false);
assert.equal(channelTools.has('voice_thread_ops'), false);
assert.equal(voicePolicy({ tools: [{ name: 'voice_enter_quiet_mode' }] }), null);
const policy = voicePolicy({ chatBackedVoice: true, tools: [...channelTools].map(name => ({ name })) });
{
  const original = { setTimeout, clearTimeout, now: Date.now };
  let time = 1000000, timer, enabled = true;
  const audio = [];
  const conn = { sessionId: 'call', voicePolicy: policy, transport: 'openai_public_realtime', dc: { readyState: 'open', send: raw => audio.push(JSON.parse(raw).response) } };
  const add = (taskId, kind, extra = {}) => queueMilestone(conn, { taskId, kind, title: taskId, sessionId: 'call', timestamp: time, ...extra }, () => enabled, () => false);
  const tick = ms => { time += ms; if (timer && time >= timer.at) { const { fn } = timer; timer = null; fn(); } };
  try {
    Date.now = () => time;
    globalThis.setTimeout = (fn, delay) => timer = { fn, at: time + delay };
    globalThis.clearTimeout = () => { timer = null; };
    add('Other', 'complete', { sessionId: 'private' });
    add('Silent', 'paused', { silent: true });
    add('Noise', 'milestone', { critical: true, text: 'Still working' });
    assert.ok(!timer);
    add('Build', 'milestone', { completedSteps: ['Setup', 'Compile'] });
    add('Build', 'complete'); add('Build', 'complete'); add('Tests', 'complete'); add('Export', 'paused');
    observeSpeech(conn, { type: 'input_audio_buffer.speech_started' });
    tick(8000); assert.equal(audio.length, 0);
    observeSpeech(conn, { type: 'input_audio_buffer.speech_stopped' });
    tick(4000); assert.equal(audio.length, 1);
    assert.match(audio[0].instructions, /Export needs attention\. 2 tasks finished\./);
    assert.deepEqual(audio[0].tools, []);
    observeSpeech(conn, { type: 'response.done' });
    add('Tests', 'complete'); add('Report', 'complete'); tick(8000); tick(81000); assert.equal(audio.length, 1);
    tick(1000); assert.equal(audio.length, 2);
    observeSpeech(conn, { type: 'response.done' });
    add('Private', 'paused'); clearMilestones(conn); tick(100000); assert.equal(audio.length, 2);
    add('Check', 'milestone', { completedSteps: ['Fetch', 'Verify sources'] }); tick(8000);
    assert.match(audio[2].instructions, /Verify sources/);
    observeSpeech(conn, { type: 'response.done' });
    add('Old', 'complete'); enabled = false; tick(8000); enabled = true; tick(100000);
    add('Expired', 'paused'); tick(110000);
    add('Lost', 'complete'); conn.dc.readyState = 'closed'; tick(8000);
    assert.equal(audio.length, 3);
    const spoken = [];
    const bridge = { sessionId: 'call', voicePolicy: policy, transport: 'codex_app_server', dc: { readyState: 'open' } };
    const speak = (_, text) => spoken.push(text);
    queueMilestone(bridge, { taskId: 'job', sessionId: 'call', timestamp: time, kind: 'complete' }, () => true, () => false, speak);
    tick(8000); await Promise.resolve();
    let accept;
    commitSpeech(bridge, { item_id: 'order' }, 'Check it');
    submitSpeech({ conn: bridge, sessionId: 'call', current: () => true, intent: 'request', speak, output() {}, submit: (_, opts) => { accept = opts.onVoiceEvent; } });
    const ids = { streamId: 's', clientRequestId: 'spoken:order' };
    accept({ ...ids, type: 'ui_preflight' });
    accept({ ...ids, type: 'voice_result', requestId: ids.clientRequestId, assistantId: 'assistant:spoken:order', sessionId: 'call', text: 'Here is your answer.' });
    assert.deepEqual(spoken, ['One task finished.']);
    observeSpeech(bridge, { type: 'response.done' });
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(spoken, ['One task finished.', 'Here is your answer.']);
  } finally {
    Date.now = original.now; globalThis.setTimeout = original.setTimeout; globalThis.clearTimeout = original.clearTimeout;
  }
  console.log('Voice milestones: three-worker digest, floor, cooldown, quiet, stale and disconnected calls passed.');
}

const requestId = 'spoken:item123';
const row = { role: 'assistant', clientRequestId: requestId, messageId: `assistant:${requestId}`, content: 'It costs $4.50. That includes tax. More below.' };
const result = voiceResult('chat', requestId, [row], row.content);
assert.equal(result.text, 'It costs $4.50. That includes tax.');
const continued = { ...row, workflowPart: 'interruption_response', workflowGroupId: 'group', messageId: 'group:continuation' };
assert.equal(voiceResult('chat', requestId, [continued], row.content).assistantId, continued.messageId);
assert.equal(voiceResult('chat', requestId, [{ ...continued, workflowGroupId: 'other' }], row.content), undefined);
assert.equal(voiceResult('chat', requestId, [row], 'not saved'), undefined);
assert.equal(voiceResult('chat', 'other', [row], row.content), undefined);
for (const content of ['', '```json\n{}', 'Password: private']) assert.equal(voiceResult('chat', requestId, [{ ...row, content }], content), undefined);
for (const mode of ['normal', 'quiet', 'changed', 'disconnect', 'reject', 'codex', 'smalltalk', 'during', 'muted', 'interrupted', 'tool', 'unrelated']) {
  const audio = [], receipts = [], sends = [];
  const conn = { sessionId: 'chat', voicePolicy: policy, transport: mode === 'codex' ? 'codex_app_server' : 'openai_public_realtime', dc: { readyState: 'open', send: raw => audio.push(JSON.parse(raw)) } };
  let active = true;
  const deps = { conn, intent: 'request', current: () => active, sessionId: 'chat', submit: (text, options) => { sends.push({ text, ...options }); }, output: receipt => receipts.push(receipt), speak: (_, text) => audio.push(text) };
  commitSpeech(conn, { item_id: 'item123' }, 'Price?');
  submitSpeech(deps);
  assert.equal(receipts.length, 0);
  const send = sends[0];
  assert.equal(send.text, 'Price?');
  send.onVoiceEvent({ type: 'ui_preflight', streamId: 's', clientRequestId: 'wrong' });
  assert.equal(receipts.length, 0);
  send.onVoiceEvent({ type: mode === 'reject' ? 'error' : 'ui_preflight', streamId: 's', clientRequestId: requestId });
  assert.equal(receipts[0].ok, mode !== 'reject');
  commitSpeech(conn, { item_id: 'item123' }, 'Price?');
  submitSpeech(deps);
  assert.equal(sends.length, 1);
  if (mode === 'reject') continue;
  if (['smalltalk', 'during', 'muted', 'interrupted', 'tool', 'unrelated'].includes(mode)) {
    if (mode === 'muted') conn.voiceWork.muted = true;
    observeSpeech(conn, { type: 'input_audio_buffer.speech_started' });
    commitSpeech(conn, { item_id: 'chat2' }, 'Can you hear me?');
    observeSpeech(conn, { type: 'response.created', response: { id: 'reply' } });
    if (mode === 'interrupted') observeSpeech(conn, { type: 'input_audio_buffer.speech_started' });
    if (mode !== 'smalltalk') {
      send.onVoiceEvent({ type: 'voice_result', streamId: 's', clientRequestId: requestId, ...result });
      send.onVoiceEvent({ type: 'final', streamId: 's', clientRequestId: requestId, voiceSuccess: true });
      assert.equal(audio.length, 0);
    }
    observeSpeech(conn, { type: 'response.done', response: { id: mode === 'unrelated' ? 'old' : 'reply', status: 'completed',
      output: [{ type: mode === 'tool' ? 'function_call' : 'message', role: 'assistant' }] } });
  }
  if (mode === 'quiet') active = false;
  if (mode === 'changed') commitSpeech(conn, { item_id: 'new' }, 'Wait');
  if (mode === 'disconnect') conn.dc.readyState = 'closed';
  for (const sessionId of ['other', 'chat', 'chat']) send.onVoiceEvent({ type: 'voice_result', streamId: 's', clientRequestId: requestId, ...result, sessionId });
  await Promise.resolve();
  assert.equal(audio.length, ['normal', 'codex', 'smalltalk', 'during'].includes(mode) ? 1 : 0);
  if (mode === 'normal') assert.equal(audio[0].response.tool_choice, 'none');
  if (mode === 'codex') assert.equal(audio[0], result.text);
}
console.log('Voice work: admission, durable row identity, replay, quiet, disconnect and read-only playback passed.');

for (const mobile of [false, true]) {
  const source = readPageSource(mobile ? 'web-ui/src/mobile/mobile-voice-realtime-runtime.js' : 'web-ui/src/pages/ChatPage.js');
  const name = mobile ? '_normalizeMobileCodexBridgeRealtimeTranscript' : 'normalizeCodexBridgeRealtimeTranscript';
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(mobile ? '\n  }' : '\n}', start);
  const normalize = Function('bridgeItem', 'realtimeBridgeTranscriptRole', '_mobileCodexBridgeTranscriptRole', 'extractRealtimeAgentEventText', '_mobileCodexBridgeEventText', `return ${source.slice(start, end)}\n}`)(bridgeItem, p => p.role, p => p.role, p => p.text, p => p.text);
  const event = normalize({ id: 32, method: 'thread/realtime/transcript/done', params: { threadId: 'call-1', role: 'user', text: 'Check tomorrow' } });
  assert.equal(event.type, 'conversation.item.input_audio_transcription.completed');
  assert.equal(event.item_id, 'bridge:call-1:32');
  const conn = { sessionId: 'chat', voicePolicy: policy, dc: { readyState: 'open' } };
  const sent = [], receipts = [], steers = [];
  const deps = { conn, sessionId: 'chat', current: () => true, intent: 'request', submit: (text, options) => sent.push({ text, ...options }), output: r => receipts.push(r), steer: body => { steers.push(body); return { success: true, runtimeId: body.expectedRuntimeId, eventId: 'steer' }; } };
  commitSpeech(conn, event, event.transcript);
  submitSpeech(deps);
  const emit = (type, extra) => sent[0].onVoiceEvent({ type, clientRequestId: sent[0].clientRequestId, streamId: 's', ...extra });
  emit('ui_preflight');
  emit('runtime_registered', { runtimeId: 'r' });
  commitSpeech(conn, { item_id: 'fix' }, 'Actually Monday');
  await submitSpeech({ ...deps, intent: 'correction' });
  assert.equal(steers[0].expectedRuntimeId, 'r');
  assert.equal(steers[0].expectedStreamId, 's');
  assert.equal(steers[0].originalRequestId, sent[0].clientRequestId);
  const dynamic = normalize({ id: 33, method: 'thread/realtime/tool/call', params: { requestId: 'rpc1', callId: 'provider1', tool: 'send_to_prometheus_chat', arguments: { intent: 'correction' } } });
  assert.equal(dynamic.call_id, 'rpc1');
  assert.equal(dynamic.__prometheusCodexToolCall, true);
  assert.equal(JSON.parse(dynamic.arguments).intent, 'correction');
  assert.equal(receipts[1].steered, true);
  assert.equal(commitSpeech(conn, event, event.transcript), false);
  commitSpeech(conn, { item_id: 'next' }, 'New request');
  submitSpeech(deps);
  assert.equal(sent.length, 1);
  assert.equal(receipts.length, 2);
  if (mobile) emit('final', { voiceSuccess: true }); else emit('done', { success: true });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(sent[1].text, 'New request');
  sent[1].onVoiceEvent({ type: 'error', clientRequestId: sent[1].clientRequestId });
  assert.equal(receipts[2].ok, false);
  conn.readback = 'spoken:next';
  assert.equal(observeSpeech(conn, { type: 'response.audio_transcript.done' }), true);
  assert.equal(observeSpeech(conn, { type: 'response.function_call_arguments.done' }), true);
  observeSpeech(conn, { type: 'input_audio_buffer.speech_started' });
  assert.equal(conn.spokenTurn, null);
}
console.log('Both Codex transcript adapters, runtime-pinned correction, waiting request and interruption passed.');

// A new item may arrive without speech_started (Codex bridge). A replay of
// the same item must not release the slot, and a failed job never starts it.
for (const interrupt of ['input_audio_buffer.speech_started', 'conversation.item.input_audio_transcription.delta', null]) {
  for (const terminal of ['final', 'done', 'error']) {
    const conn = { sessionId: 'chat', voicePolicy: policy, dc: { readyState: 'open' } };
    const sent = [], replies = [];
    const say = id => {
      assert.ok(commitSpeech(conn, { item_id: id }, id));
      submitSpeech({ conn, intent: 'request', current: () => true, sessionId: 'chat',
        submit: (text, opts) => sent.push({ text, ...opts }), output: r => replies.push(r.ok) });
    };
    say('first');
    const emit = type => sent[0].onVoiceEvent({ type, streamId: 'a', clientRequestId: 'spoken:first', success: true, voiceSuccess: true });
    emit('ui_preflight');
    say('old');
    const waiting = conn.voiceWork.waiting;
    assert.equal(commitSpeech(conn, { item_id: 'old' }, 'old'), false);
    assert.equal(conn.voiceWork.waiting, waiting);
    if (interrupt) {
      observeSpeech(conn, { type: interrupt });
      assert.equal(conn.voiceWork.waiting, null);
    }
    say('new');
    assert.deepEqual(replies, [true]);
    emit(terminal);
    emit('done');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(sent.map(s => s.text), terminal === 'error' ? ['first'] : ['first', 'new']);
    if (sent[1]) sent[1].onVoiceEvent({ type: 'error', clientRequestId: 'spoken:new' });
    assert.deepEqual(replies, [true, false]);
  }
}

// Exercise the actual preference handlers with a disposable gateway configuration.
const config = { voice: { defaults: { voice: 'keep' } }, llm: { provider: 'typed' } };
const manager = { getConfig: () => config, updateConfig: patch => Object.assign(config, patch) };
const handlers = {};
let connected = true;
const mocks = {
  express: { Router: () => Object.fromEntries(['get', 'put', 'post', 'delete'].map(method => [method, (path, ...args) => { handlers[method + path] = args.at(-1); }])) },
  '../../config/config': { getConfig: () => manager },
  '../../providers/provider-registry': { getProviderStaticModels: () => ['work'], isKnownProviderId: () => true },
  '../../providers/reasoning-capabilities': { getReasoningCapability: () => ({ efforts: ['medium'] }), supportsFastSpeed: () => false },
  '../../providers/usage-awareness': { listCredentialedModelProviderIds: () => connected ? ['voice'] : [] },
  '../chat/chat-model-route': { validateChatModelRoute: route => ({ availability: 'ready', effective: route }), captureChatTurnRouteSnapshot: () => ({ snapshot: { providerId: 'typed' } }) },
  '../chat/turn-route-snapshot': { captureTurnRouteSnapshot: route => Object.freeze(route) },
  './chat/voice/chat-work': { chatVoiceEnabled: true },
  './secure-access.router': { secureInputTransportAllowed: () => true, ownerSurfaceState: req => ({ canApprove: req.owner }) },
  'node:crypto': await import('node:crypto'),
};
function isolatedModule(path) {
  const module = { exports: {} };
  const js = transformSync(readPageSource(path), { loader: 'ts', format: 'cjs' }).code;
  Function('module', 'require', js)(module, key => mocks[key] || {});
  return module.exports;
}
const routes = mocks['../voice/work-route'] = isolatedModule('src/gateway/voice/work-route.ts');
isolatedModule('src/gateway/routes/voice-providers.router.ts');
function saveRoute(route, expectedRevision, owner = true) {
  const res = { code: 200, setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  handlers['put/api/voice/work-route']({ body: { route, expectedRevision }, owner }, res);
  return res;
}
assert.equal(routes.captureSpokenRoute('chat').providerId, 'typed');
const custom = { providerId: 'voice', model: 'work', reasoningEffort: 'medium', speed: 'standard' };
assert.equal(saveRoute(custom, null, false).code, 403);
assert.equal(saveRoute({ ...custom, speed: 'fast' }, null).code, 400);
assert.equal(saveRoute({ ...custom, reasoningEffort: 'ultra' }, null).code, 400);
const saved = saveRoute(custom, null);
assert.equal(saved.code, 200);
const admitted = routes.captureSpokenRoute('chat');
assert.equal(admitted.model, 'work');
assert.equal(saveRoute(null, null).code, 409);
const cleared = saveRoute({ ...custom, reasoningEffort: undefined }, saved.body.revision);
assert.equal(cleared.body.route.reasoningEffort, null);
assert.equal(cleared.body.route.accountId, null);
assert.equal(routes.captureSpokenRoute('chat').reasoningEffort, undefined);
connected = false;
assert.throws(() => routes.captureSpokenRoute('chat'), /Reconnect/);
assert.equal(saveRoute(null, cleared.body.revision).code, 200);
assert.equal(routes.captureSpokenRoute('chat').providerId, 'typed');
assert.equal(admitted.model, 'work');
assert.equal(config.voice.defaults.voice, 'keep');
assert.equal(config.llm.provider, 'typed');
console.log('Voice route: owner, stale save, capabilities, account loss, snapshot isolation and reset passed.');

// Final transcripts are no longer streaming by the time the tool fires.
const runtime = readFileSync('web-ui/src/mobile/mobile-voice-runtime.js', 'utf8');
const startPromote = runtime.indexOf('function _promoteMobileRealtimeUserDraft(');
const promoteSource = runtime.slice(startPromote, runtime.indexOf('\n  }', startPromote) + 4);
const previous = { role: 'user', content: 'Same words', streaming: false };
const committed = { ...previous, voiceRealtimeLive: false };
const threads = { chat: [previous, committed], other: [] };
const promote = Function('__pmChat', '_nowTime', `return ${promoteSource}`)({ threads }, () => 'now');
const options = { onVoiceEvent() {}, voiceRow: committed, clientRequestId: requestId, realtimeAgentChatHandoff: true };
assert.equal(promote('other', ['chat'], 'Same words', options), false);
assert.equal(promote('chat', [], 'Same words', options), true);
assert.equal(threads.chat.length, 2);
assert.equal(previous._clientRequestId, undefined);
assert.equal(committed._clientRequestId, requestId);
console.log('Finalized mobile speech promotes only the bound row, never a matching earlier phrase.');

// Exercise the actual wire format and both consumers, not just coordinator callbacks.
const sourceOf = path => readPageSource(path).replace(/\r\n/g, '\n');
const wire = sourceOf('src/gateway/routes/chat/pipeline/stream.ts');
const makeSender = Function(transformSync(wire.slice(wire.indexOf('function createSSESender('), wire.indexOf('export async function streamExisting')), { loader: 'ts' }).code + '\nreturn createSSESender;')();
const frames = [];
const emitFrame = makeSender({ write: data => frames.push(data) });
const trace = { clientRequestId: requestId, streamId: 'stream' };
emitFrame('ui_preflight', trace);
emitFrame('runtime_registered', { ...trace, runtimeId: 'work' });
emitFrame('voice_result', { ...trace, ...result, streamId: 'old' });
emitFrame('voice_result', { ...trace, ...result });
emitFrame('final', { ...trace, voiceSuccess: true, text: row.content });
const apiSource = sourceOf('web-ui/src/mobile/mobile-api.js');
const page = sourceOf('web-ui/src/mobile/mobile-voice-page.js');
const streamOptions = page.slice(page.indexOf('const stream = context.streamChat({ message: finalText,'), page.indexOf('let voiceStopSent = false;'));
assert.equal(streamOptions.match(/\bonEvent:/g)?.length, 1, 'Do not shadow the mobile admission callback');
const eventHandler = streamOptions.match(/onEvent: (\(evt\) => \{[\s\S]*?\n      \}),/)[1];
const desktopSend = sourceOf('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js');
const decode = desktopSend.slice(desktopSend.indexOf('if (!line.startsWith(\'data: \'))'), desktopSend.indexOf('options.onVoiceEvent?.(event);') + 'options.onVoiceEvent?.(event);'.length);
for (const provider of ['openai_ws', 'xai', 'codex']) {
  for (const phone of [false, true]) {
    const sounds = [], confirmations = [];
    const conn = { sessionId: 'chat', provider, voicePolicy: policy, transport: provider === 'codex' ? 'codex_app_server' : '', dc: { readyState: 'open', send: msg => sounds.push(JSON.parse(msg)) } };
    commitSpeech(conn, { item_id: 'item123' }, 'Price?');
    let options;
    submitSpeech({ conn, intent: 'request', sessionId: 'chat', current: () => true, submit: (_, opts) => { options = opts; }, output: r => confirmations.push(r), speak: (_, text) => sounds.push(text) });
    if (phone) {
      const stream = Function('fetch', 'readChunkWithIdleTimeout', `const _buildUrl = x => x, _mobileRequestToken = () => '', _assertMobileRequestTarget = () => {}, MOBILE_STREAM_IDLE_TIMEOUT_MS = 500; return ${apiSource.slice(apiSource.indexOf('function streamChat('))}`)(async () => new Response(frames.join('')), reader => reader.read());
      await new Promise((resolve, reject) => stream({ message: 'Price?', sessionId: 'chat', clientRequestId: requestId }, { onEvent: Function('options', `return ${eventHandler}`)(options), onFinal: resolve, onError: reject }));
    } else {
      Function('lines', 'options', `for (const line of lines) { ${decode} }`)(frames.join('').split('\n'), options);
    }
    await Promise.resolve();
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].started, true);
    assert.equal(sounds.length, provider === 'xai' ? 0 : 1);
    assert.equal(conn.voiceWork, null);
  }
}
console.log('Gateway SSE encoding → desktop line consumer and mobile streamChat + voice callback passed; xAI written-only.');

const admission = await load('src/gateway/chat/turn-coordinator.ts', 'ts');
const fingerprint = admission.fingerprintMainChatRequest({ message: 'Price?' });
const key = admission.mainChatRequestDedupeKey('chat', requestId);
const prior = { at: 1, sessionId: 'chat', streamId: 'stream', fingerprint };
admission.mainChatRequestDedupe.set(key, prior);
admission.pruneMainChatRequestDedupe(() => ({ active: true, streamId: 'stream' }));
assert.equal(admission.mainChatRequestDedupe.get(key), prior);
const decide = input => admission.decideTurnAdmission({ active: true, clientRequestId: requestId, fingerprint, ...input }).kind;
assert.equal(decide({}), 'busy');
assert.equal(decide({ previous: prior }), 'duplicate');
assert.equal(decide({ previous: prior, fingerprint: 'changed' }), 'idempotency_conflict');
admission.pruneMainChatRequestDedupe(() => null);
assert.equal(admission.mainChatRequestDedupe.has(key), false);
