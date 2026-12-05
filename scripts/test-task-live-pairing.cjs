// Exercise the real approval route with disposable devices and isolated config.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'live-pair-test-'));
Object.assign(process.env,{PROMETHEUS_APP_DATA_DIR:dir,PROMETHEUS_DATA_DIR:dir,PROMETHEUS_WORKSPACE_DIR:path.join(dir,'ws'),PROMETHEUS_PAIRING_ADMIN_TOKEN:'fixture-desktop-authority'});
const express=require('express'),store=require('../dist/gateway/pairing/pairing-store'),{router}=require('../dist/gateway/routes/pairing.router');
(async()=>{const app=express();app.use(express.json(),router);const srv=app.listen(0,'127.0.0.1');await new Promise(r=>srv.once('listening',r));try{
for (const [scope,expected] of [[undefined,false],['desktop-live-v1',true]]){
const c=store.createPairingChallenge(),q=store.createPendingRequest({challengeId:c.id,deviceName:'Fixture',deviceFingerprint:'fixture',userAgent:'',ipHint:''});
const r=await fetch(`http://127.0.0.1:${srv.address().port}/api/pairing/approve`,{method:'POST',headers:{'content-type':'application/json','x-prometheus-pairing-admin':'fixture-desktop-authority'},body:JSON.stringify({requestId:q.id,pairingScope:scope})});assert.equal(r.status,200);
const token=store.consumePendingRequestToken(q.id),device=store.verifyDeviceToken(token);assert(device);assert.equal(device.desktopLive,expected);store.setDeviceEnabled(device.id,false);assert.equal(store.verifyDeviceToken(token),null);
}console.log('PASS ordinary desktop pairing records disclosed scope only; original clients remain unchanged; disabling revokes both.');
}finally{srv.closeAllConnections();srv.close();fs.rmSync(dir,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
