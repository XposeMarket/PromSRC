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
  console.log('PASS durable steer channels: phone voice, desktop voice, phone queue and unknown source'); process.exit(0);
}
