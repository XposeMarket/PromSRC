// Isolated Electron fixture; no real credentials, clipboard, profile or gateway.
'use strict';
const assert=require('node:assert/strict'), crypto=require('node:crypto');
if(!process.versions.electron){const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;process.exit(require('child_process').spawnSync(require('electron'),[__filename],{env,stdio:'inherit',timeout:30000}).status??1)}
const {app,BrowserWindow,ipcMain}=require('electron');
const profile=require('fs').mkdtempSync(require('path').join(require('os').tmpdir(),'plugin-test-'));app.setPath('userData',profile);
app.whenReady().then(async()=>{
 const id='credential_session_'+crypto.randomUUID(),attemptId='conn_attempt_'+crypto.randomUUID(),route='/api/connection-secure-input/'+id;
 let saves=0,locked=false,open,adapter='api-key';const token='fixture-owner',dummy='fixture-key-not-valid';
 const server=require('node:http').createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;let data;
 if(req.url.endsWith('/lock')) {locked=JSON.parse(body).active;data={};}
 else if(req.method==='GET'&&req.url===route)data={valid:true,attemptId,serviceId:'shopmonkey',expiresAt:new Date(Date.now()+60000),fields:[{label:'API Key',key:'apiKey',required:true}]};
 else if(req.method==='GET')data={attempt:{serviceId:'shopmonkey',state:'awaiting_secure_input',requiredUserAction:{credentialSessionId:id},plan:{strategy:{adapter}}}};
 else {assert(locked);assert.equal(req.url,route);assert.equal(req.headers.cookie,'prom_sa_owner='+token);assert.deepEqual(JSON.parse(body),{values:{apiKey:dummy}});const [v,ts,n,mac]=req.headers['x-prom-owner-consent'].split('.');const key=crypto.createHmac('sha256',token).update('prometheus-owner-consent-v1').digest();assert.equal(mac,crypto.createHmac('sha256',key).update(`${v}|${ts}|${n}|POST|${route}|${crypto.createHash('sha256').update(body).digest('hex')}`).digest('hex'));saves++;data={success:true};}res.end(JSON.stringify(data));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const getGatewayUrl=()=>`http://127.0.0.1:${server.address().port}`;const parent=new BrowserWindow({show:false});const deps={ipcMain,app,BrowserWindow,getParent:()=>parent,getGatewayUrl,ownerToken:token};const ownerConsent=require('../electron/owner-consent').createOwnerConsent(deps);
 require('../electron/plugin-key-entry').install({...deps,ownerConsent,handleTrustedMain:(_,fn)=>open=fn});
 adapter='other';assert.equal(await open(null,id),'unsupported');adapter='api-key';
 const ready=new Promise(r=>app.once('browser-window-created',(_,win)=>win.once('ready-to-show',()=>r(win))));const result=open(null,id);const win=await ready;assert(locked);assert.equal(await win.webContents.executeJavaScript('document.querySelectorAll("canvas").length'),0);
 // Electron fixture supplies dummy input and a trusted Enter keystroke. No production automation channels involved.
 await win.webContents.executeJavaScript('document.querySelector("input").focus()');await win.webContents.insertText(dummy);assert.equal(await win.webContents.executeJavaScript('document.querySelector("input").value.length'),dummy.length);const pos=await win.webContents.executeJavaScript('(()=>{const r=document.querySelector("button").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()'); for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...pos,button:'left',clickCount:1});
 assert.equal(await result,'saved');assert.equal(saves,1);assert.equal(locked,false);
 // Run the Plugins page action and its inline renderer against a fixture session.
 const source=require('fs').readFileSync(require('path').join(__dirname,'../web-ui/src/pages/ConnectionsPage.js'),'utf8');
 const helpers=source.slice(source.indexOf('async function inlinePluginCredentials'),source.indexOf('async function saveConnectorCredentials'));
 assert(helpers.includes('function renderCredentialForm'));await parent.loadURL('data:text/html,<main id="cv-actions"></main>');
 const nonce=crypto.randomUUID();ipcMain.handle('fixture:'+nonce,()=>open(null,id,'inline'));
 await parent.webContents.executeJavaScript(`window.activeConnectorId='shopmonkey';window.getConnectorById=()=>({id:'shopmonkey',authType:'api_key'});window.getLatestConnectionAttempt=()=>({id:'${attemptId}',state:'awaiting_secure_input'});window.api=async()=>({attempt:{serviceId:'shopmonkey',state:'awaiting_secure_input',requiredUserAction:{credentialSessionId:'${id}'}}});window.loadConnectionsState=()=>{};window.prometheusOwnerConsent={openInlinePluginKey:()=>new Promise(r=>window.done=r)};${helpers};void renderCredentialForm('shopmonkey')`);
 assert.equal(await parent.webContents.executeJavaScript('document.querySelector("[data-plugin-key-session]").dataset.pluginKeySession'),id);
 const inline=open(null,id,'inline'); let child;for(let i=0;i<100;i++){child=parent.contentView.children.find(c=>c.webContents&&c.getBounds().width>20);if(child)break;await new Promise(r=>setTimeout(r,50));}assert(child,'Inline fields attached to Plugins page');assert.equal(BrowserWindow.getAllWindows().length,1);
 const content=child.webContents;await content.executeJavaScript('document.querySelector("input").focus()');await content.insertText(dummy);const point=await content.executeJavaScript('(()=>{const r=document.querySelector("button").getBoundingClientRect();return {x:Math.round(r.x+5),y:Math.round(r.y+5)}})()');for(const type of ['mouseDown','mouseUp'])content.sendInputEvent({type,...point,button:'left',clickCount:1});assert.equal(await inline,'saved');await parent.webContents.executeJavaScript("window.done('saved')");assert.equal(await parent.webContents.executeJavaScript('document.querySelector("main").textContent'),'Credentials saved.');assert.equal(saves,2);assert.equal(locked,false);console.log('PASS Plugins detail: inline entry and Save Credentials, one window, one additional signed save.');console.log('PASS native plugin entry: dummy key saved once, no code, signed body, automation lock released; unrelated adapter excluded.');app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
