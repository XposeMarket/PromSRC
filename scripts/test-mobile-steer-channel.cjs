// Use a child so all persistence, background timers and module state stay in the fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
    const match = fs.readFileSync(file,'utf8').match(/JSON\.stringify\(\{ sessionId, message, source: '([^']*realtime_agent_steer)' \}\)/);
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
    assert.equal(ops.buildPrometheusThreadLinksArtifact(args, out).items[0].message, 'peer says hi');
    console.log('PASS peer thread steer is visible in both chats'); process.exit(0);
  })().catch(error => { console.error(error); process.exit(1); });
}
