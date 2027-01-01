// Use a child so all persistence, background timers and module state stay in the fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readPageSource } = require('./lib/page-source.cjs');
if (process.argv[2] !== '--fixture') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-phone-steer-'));
  try {
    const child = require('node:child_process').spawnSync(process.execPath, ['--require','tsx/cjs',__filename,'--fixture'], {
      stdio:'inherit', timeout:60000, env:{...process.env, PROMETHEUS_DATA_DIR:root, PROMETHEUS_WORKSPACE_DIR:root, APPDATA:root, HOME:root, USERPROFILE:root} });
    assert.ifError(child.error); assert.equal(child.status,0);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
} else {
  const { registerLiveRuntime } = require('../src/gateway/live-runtime-registry');
  const { applyChatSteer } = require('../src/gateway/routes/chat/steer');
  const { getSession } = require('../src/gateway/session');
  const voiceSource = file => {
    const match = readPageSource(file).match(/JSON\.stringify\(\{ sessionId, message, source: '([^']*realtime_agent_steer)' \}\)/);
    assert.ok(match, file); return match[1];
  };
  for (const [i,[source,expected]] of [[voiceSource('web-ui/src/mobile/mobile-voice-realtime-runtime.js'),'mobile'],[voiceSource('web-ui/src/pages/ChatPage.js'),'web'],['mobile_queue_button','mobile'],['mobile_unknown','web']].entries()) {
    const sessionId = `fixture_phone_steer_${i}`;
    registerLiveRuntime({kind:'main_chat', sessionId, label:'fixture'});
    const result = applyChatSteer({sessionId, message:'isolated steer',source},()=>null,{notifyWaiters:false});
    assert.equal(result.status,200); assert.equal(getSession(sessionId).history.find(row=>row.role==='user').channel,expected,source);
  }
  console.log('PASS durable steer channels: phone voice, desktop voice, phone queue and unknown source');
  (async () => {
    // A steer sent from another chat is saved and labelled in the target chat.
    const { touchSession } = require('../src/gateway/session');
    const { listLiveRuntimes, consumePendingRuntimeSteersForSession } = require('../src/gateway/live-runtime-registry');
    const ops = require('../src/gateway/threads/thread-ops');
    ops.setThreadSteerDelivery((body, internal) => applyChatSteer(body, () => null, internal));
    touchSession('fixture_sender', { channel:'web', title:'Sender chat' });
    touchSession('fixture_target', { channel:'web', title:'Target chat' });
    for (const id of ['fixture_sender', 'fixture_target']) require('../src/gateway/session').flushSession(id);
    registerLiveRuntime({ kind:'main_chat', sessionId:'fixture_target', label:'fixture' });
    const args = { action:'steer', session_id:'fixture_target', message:'peer says hi' };
    const out = await ops.executePrometheusThreadOps('fixture_sender', args, {});
    assert.equal(out.ok, true);
    const rows = getSession('fixture_target').history.filter(row => row.role === 'user');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, 'peer says hi');
    assert.equal(rows[0].channelLabel, 'peer_thread');
    assert.equal(rows[0].workflowLabel, 'Message from Sender chat');
    const runtime = listLiveRuntimes().find(item => item.sessionId === 'fixture_target');
    const steers = consumePendingRuntimeSteersForSession('fixture_target', 16, runtime.id);
    assert.equal(steers.length, 1, 'the model still receives it exactly once');
    assert.equal(steers[0].requiresWorkerResponse, true);
    const { threadLinkItems } = await import('../web-ui/src/features/chat/core/thread-link-items.js');
    const link = ops.buildPrometheusThreadLinksArtifact(args, out);
    const first = link.items[0];
    assert.equal(first.message, 'peer says hi');
    const latest = { ...first, message: 'new instructions' };
    const other = { sessionId: 'another', label: 'Thread created' };
    const status = { type: 'thread_links', id: 'thread-links:status:another', items: [{ ...other, label: 'Thread status' }] };
    assert.deepEqual(threadLinkItems({ richArtifacts: [link, { type: 'thread_links', items: [other, latest] }, status] }), [latest, other]);
    assert.deepEqual(threadLinkItems({ richArtifacts: [status] }), []);
    for (const action of ['read', 'status', 'list', 'find']) {
      assert.equal(ops.buildPrometheusThreadLinksArtifact({ ...args, action }, out), null, action);
    }
    assert.equal(ops.buildPrometheusThreadLinksArtifact(args, { deduped: true }), null);
    assert.equal(ops.buildPrometheusThreadLinksArtifact({ ...args, action: 'open' }, { reopened: false }), null);
    // Held for a run that is still starting: no row until the model has it, then exactly one.
    const registry = require('../src/gateway/live-runtime-registry');
    const { attributedMessageContent, steerBatchHeading } = require('../src/gateway/threads/peer-message-label');
    const { buildChatSteerContextBlock } = require('../src/gateway/routes/chat/voice/narrator');
    touchSession('fixture_starting', { channel:'web', title:'Starting chat' });
    const held = registry.addPendingRuntimeSteerForSession('fixture_starting', { message:'early note', source:'peer_session:fixture_sender', queueIfStarting:true });
    assert.equal(held.ok, true);
    const startingId = registerLiveRuntime({ kind:'main_chat', sessionId:'fixture_starting', label:'fixture' });
    const early = consumePendingRuntimeSteersForSession('fixture_starting', 16, startingId);
    const peerRows = () => getSession('fixture_starting').history.filter(row => row.channelLabel === 'peer_thread');
    assert.equal(early.length, 1); assert.equal(peerRows().length, 0);
    registry.markRuntimeSteersDelivered(early); registry.markRuntimeSteersDelivered(early);
    assert.equal(peerRows().length, 1);
    assert.equal(peerRows()[0].workflowLabel, 'Message from Sender chat');
    assert.equal(consumePendingRuntimeSteersForSession('fixture_starting', 16, startingId).length, 0, 'showing it never queues it again');
    // The model is told who wrote it, live and in later turns. The user's own steers are unchanged.
    const block = buildChatSteerContextBlock(early[0]);
    assert.match(block, /Sender chat[\s\S]*early note[\s\S]*user did not write it/); assert.doesNotMatch(block, /User steer|user sent this/i);
    assert.match(attributedMessageContent(peerRows()[0]), /^\[Message from Sender chat\. Sent by another Prometheus chat, not by the user\.\]\nearly note$/);
    assert.equal(attributedMessageContent({ role:'user', content:'mine', channelLabel:'steer' }), 'mine');
    assert.match(buildChatSteerContextBlock({ id:'u', source:'web', message:'mine' }), /User steer: mine/);
    // Both arriving together: only the user's words get the user's priority.
    const [peer, own] = [{ source:'peer_session:fixture_sender' }, { source:'web' }];
    assert.match(steerBatchHeading([own]), /^\[NEW MESSAGE FROM THE USER/);
    assert.match(steerBatchHeading([peer, peer]), /^\[NEW MESSAGE FROM ANOTHER CHAT/);
    for (const mixed of [[own, peer], [peer, own]]) {
      assert.doesNotMatch(steerBatchHeading(mixed), /MESSAGE FROM THE USER/);
      assert.match(steerBatchHeading(mixed), /user did not write those\. Only the user's own messages take priority/);
    }
    assert.match(require('node:fs').readFileSync(require.resolve('../src/gateway/routes/chat/pipeline/interactive-turn'), 'utf8'),
      /if \(turnOrigin\.channel !== 'system' &&[^\n]*\n\s*const activeGoal/, 'a peer message never becomes a Goal requirement');
    console.log('PASS peer thread steer is visible in both chats'); process.exit(0);
  })().catch(error => { console.error(error); process.exit(1); });
}
