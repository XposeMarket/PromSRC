// Exercise real pairing routes and disposable device records. No real PC grants.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-pair-test-'));
Object.assign(process.env, { PROMETHEUS_APP_DATA_DIR: dir, PROMETHEUS_DATA_DIR: dir, PROMETHEUS_WORKSPACE_DIR: path.join(dir, 'ws'), PROMETHEUS_ELECTRON_MANAGED: '0' });
// Start as a real standalone administrator, not as an unauthenticated request to a managed PC.
delete process.env.PROMETHEUS_PAIRING_ADMIN_TOKEN;
const express = require('express'), store = require('../dist/gateway/pairing/pairing-store');
const {router} = require('../dist/gateway/routes/pairing.router');
const {createTaskLiveRouter, resolveTaskLiveAccess} = require('../dist/gateway/routes/task-live.router');
const {TaskLiveViews} = require('../dist/gateway/task-live-view');
const {loadSharp} = require('../dist/image-generation/sharp-loader');
(async () => {
  const app = express(); app.use(express.json(), router);
  const views = new TaskLiveViews(() => true), delivered = [];
  const pixels = await loadSharp()({create:{width:16,height:8,channels:3,background:'navy'}}).png().toBuffer();
  app.use('/test-live', createTaskLiveRouter({
    views, access:resolveTaskLiveAccess, privateNow:()=>false,
    grab:async (_r, surface) => ({bytes:pixels, target:surface, bounds:{left:0,top:0,width:16,height:8}}),
    deliver:async (_sid, frame, input, valid) => { valid(); delivered.push([frame.surface,input.kind]); },
  }));
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const pending = () => store.createPendingRequest({challengeId:store.createPairingChallenge().id, deviceName:'Fixture', deviceFingerprint:'fixture', userAgent:'', ipHint:''});
  const approve = (requestId, pairingScope, native = false) => fetch(`http://127.0.0.1:${srv.address().port}/api/pairing/approve`, {
    method:'POST', headers:{'content-type':'application/json', ...(native ? {'x-prometheus-pairing-admin':'fixture-desktop-authority'} : {})}, body:JSON.stringify({requestId,pairingScope}),
  });
  try {
    const held = pending();
    const denied = await approve(held.id, 'desktop-live-v1');
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /request is still pending/);
    assert.equal(store.getPendingRequest(held.id).status,'pending');
    assert.equal(store.listPairedDevices().length,0,'no misleading browser-only pairing was created');
    const standalone = pending();
    assert.equal((await (await approve(standalone.id,undefined)).json()).desktopLive,false,'standalone can still do normal pairing');
    process.env.PROMETHEUS_PAIRING_ADMIN_TOKEN = 'fixture-desktop-authority';
    for (const [q, scope, expected] of [[pending(),undefined,false],[held,'desktop-live-v1',true]]) {
      const r = await approve(q.id,scope,true); assert.equal(r.status,200); assert.equal((await r.json()).desktopLive,expected);
      const token = store.consumePendingRequestToken(q.id), device = store.verifyDeviceToken(token);
      assert(device); assert.equal(device.desktopLive,expected);
      const origin = `http://127.0.0.1:${srv.address().port}`;
      const live = (action, surface, body={}) => fetch(`${origin}/test-live/${action}`, {method:'POST',
        headers:{'content-type':'application/json',origin,'x-pairing-token':token},
        body:JSON.stringify({sessionId:'fixture-chat',run:'fixture-run',surface,...body})});
      views.bind('fixture-run','fixture-chat',device.id);
      await views.agent('fixture-chat','browser_snapshot',async () => true, () => false);
      const state = await (await live('state','browser')).json();
      assert.deepEqual(state.surfaces,expected ? ['browser','desktop'] : ['browser']);
      const browser = await live('frame','browser');
      assert.equal(browser.status,200); assert.match((await browser.json()).image,/^data:image\/jpeg;base64,/);
      const desktop = await live('frame','desktop');
      assert.equal(desktop.status,expected ? 200 : 409);
      if (expected) {
        const shot = await desktop.json(); assert.match(shot.image,/^data:image\/jpeg;base64,/);
        assert.equal((await live('take','desktop',{frame:shot.id})).status,200);
        assert.equal((await live('input','desktop',{frame:shot.id,kind:'click',x:.5,y:.5})).status,200);
        assert.deepEqual(delivered,[['desktop','click']]);
        assert.equal((await live('release','desktop')).status,200);
      }
      store.setDeviceEnabled(device.id,false); assert.equal(store.verifyDeviceToken(token),null);
      assert.equal((await live('state','browser')).status,403);
    }
    console.log('PASS one PC-issued fixture pairing for Browser and Desktop frames, Desktop click, old scope isolation, pending denial and disable revocation');
  } finally { srv.closeAllConnections(); srv.close(); fs.rmSync(dir,{recursive:true,force:true}); }
})().catch(e => { console.error(e); process.exitCode = 1; });
