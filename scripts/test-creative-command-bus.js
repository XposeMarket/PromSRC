const assert = require('assert');

const {
  normalizeCreativeCommandTimeoutMs,
  sendCreativeCommand,
  markCreativeBridgeReady,
  forgetCreativeBridge,
  handleCreativeCommandAck,
  handleCreativeCommandResult,
  getCreativeBridgeReadiness,
} = require('../dist/gateway/creative/command-bus.js');

(async () => {
  assert.strictEqual(normalizeCreativeCommandTimeoutMs(undefined), 8000);
  assert.strictEqual(normalizeCreativeCommandTimeoutMs(120000), 120000);
  assert.strictEqual(normalizeCreativeCommandTimeoutMs(999999), 720000);
  assert.strictEqual(normalizeCreativeCommandTimeoutMs(1), 500);

  let broadcasted = false;
  const result = await sendCreativeCommand(
    () => {
      broadcasted = true;
    },
    {
      sessionId: 'telegram_test_session',
      mode: 'video',
      command: 'export',
      timeoutMs: 120000,
    },
  );

  assert.strictEqual(broadcasted, false, 'should not broadcast when no creative editor client is connected');
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.code, 'CREATIVE_EDITOR_UNAVAILABLE');
  assert.strictEqual(result.readiness, 'unavailable');
  assert.match(String(result.error || ''), /registered the Creative editor command handler/i);
  assert.match(String(result.error || ''), /CLI HyperFrames tools remain available/i);

  markCreativeBridgeReady({ bridgeId: 'editor-a', sessionId: 'telegram_test_session', creativeMode: 'video', surface: 'chat-page' });
  assert.strictEqual(getCreativeBridgeReadiness().ready, true);
  const timedOut = await sendCreativeCommand(() => { broadcasted = true; }, {
    sessionId: 'telegram_test_session', mode: 'video', command: 'get_state', timeoutMs: 500,
  });
  assert.strictEqual(broadcasted, true, 'registered creative handler should receive command broadcasts');
  assert.strictEqual(timedOut.code, 'CREATIVE_EDITOR_TIMEOUT');

  markCreativeBridgeReady({bridgeId:'editor-b', sessionId:'other-chat'});
  let sent;
  const receipt = sendCreativeCommand(msg => { sent = msg; }, {sessionId:'telegram_test_session', mode:'video', command:'composition_move_clip'});
  assert.equal(sent.targetBridgeId, 'editor-a');
  markCreativeBridgeReady({bridgeId:'editor-b', sessionId:'other-chat'});
  const reply = {commandId:sent.commandId, sessionId:sent.sessionId, success:true};
  assert.equal(handleCreativeCommandAck({...reply,bridgeId:'editor-b'}),false);
  assert.equal(handleCreativeCommandResult({...reply,bridgeId:'editor-b'}),false);
  assert.equal(handleCreativeCommandAck({...reply,bridgeId:'editor-a'}),true);
  assert.equal(handleCreativeCommandResult({...reply,bridgeId:'editor-a'}),true);
  assert.equal((await receipt).success,true);
  forgetCreativeBridge('editor-a');
  forgetCreativeBridge('editor-b');
  assert.equal(getCreativeBridgeReadiness().ready,false);
  console.log('creative command bus tests passed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
