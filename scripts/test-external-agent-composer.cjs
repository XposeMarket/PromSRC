const fs=require('fs'),path=require('path'),http=require('http'),assert=require('assert');
const {chromium}=require('playwright');
const root=process.cwd();
const shots=path.join(root,'.pr','external-agent-shots');fs.mkdirSync(shots,{recursive:true});
const desktop=fs.readFileSync('web-ui/index.html','utf8');
const start=desktop.indexOf('<div class="chat-input-area">');
const end=desktop.indexOf('id="chat-file-input"',start);
// Actual composer markup, not a recreation; trim after its last enclosing controls below via DOM.
const fragment=desktop.slice(start,desktop.indexOf('</section>',end)>end?desktop.indexOf('</section>',end):end+1000);
const styles=[...desktop.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(m=>m[0].replace(/href="(?!https?:|\/)([^"]+)"/, 'href="/web-ui/$1"')).join('');
const shell=`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<link rel="stylesheet" href="/web-ui/src/styles/external-agents.css"><style>:root{--bg:#141414;--text:#e8e8e8;--muted:#999;--brand:#e9b64b;--border:#444;--panel:#202020;--surface:#222}body{background:var(--bg);color:var(--text);font:14px system-ui;margin:0;padding:40px}#chat-view{max-width:760px;margin:220px auto 0}.chat-input-area{background:#202020;border:1px solid #444;padding:15px}.chat-input-row,.agent-toggle,.chat-model-switcher-wrap{display:flex;align-items:center;gap:8px}.chat-composer-input-wrap{flex:1}textarea{box-sizing:border-box;width:100%;background:transparent;color:inherit;border:0;font:inherit;resize:none}.chat-hint{flex:1}button{color:inherit}button[hidden],[hidden]{display:none!important}.pm-new-chat-context-row{width:100%;padding:15px;background:#222;color:inherit;border:1px solid #444;border-radius:12px;display:flex;gap:12px}.pm-new-chat-context-value{flex:1;text-align:left}.pm-new-chat-context-value small{display:block;color:#999}#pm-new-chat-context-dock{display:grid;gap:8px;max-width:400px;margin:auto}</style></head><body><div id="chat-view" class="chat-empty"><div id="chat-new-context-dock"><button id="chat-new-context-trigger">Chat · Project</button></div>${fragment}</div><script>window.activeChatSessionId='fixture';window.handleSendStop=()=>window.sent=true;window.toggleComposerTranscription=()=>window.dictated=true;window.toggleModelSwitcher=()=>{};window.toggleChatContextWindowPopover=()=>{};</script></body></html>`;
let enabled=true;let binding=null;const responses=[];
const server=http.createServer((req,res)=>{
 if(req.url==='/fixture'){res.setHeader('content-type','text/html');return res.end(shell);}
 if(req.url.startsWith('/api/')){res.setHeader('content-type','application/json');if(req.method==='POST'){let b='';req.on('data',x=>b+=x);req.on('end',()=>{responses.push(JSON.parse(b));res.end('{"success":true}');});return;}
 if(req.url==='/api/external-agents')return res.end(JSON.stringify({agents:enabled?[{id:'codex',name:'Codex',tile:'Cx',enabled:true,selectable:true,status:'ready'}]:[]}));
 if(req.url.includes('/sessions/'))return res.end(JSON.stringify({externalAgent:binding}));
 return res.end('{}');}
 const file=path.join(root,decodeURIComponent(req.url.split('?')[0]));if(!file.startsWith(root)||!fs.existsSync(file)){res.statusCode=404;return res.end();}res.setHeader('content-type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/plain');fs.createReadStream(file).pipe(res);
});
(async()=>{await new Promise(r=>server.listen(18929,'127.0.0.1',r));const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),headless:true});try{const page=await browser.newPage({viewport:{width:1100,height:780}});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('http://127.0.0.1:18929/fixture');
 await page.evaluate(async()=>{window.ui=await import('/web-ui/src/chat/external-agent-ui.js');await import('/web-ui/src/chat/external-agent-desktop.js');});await page.waitForSelector('.ea-minimal-composer .agent-toggle .chat-attach-btn');
 assert.ok(await page.locator('.chat-attachment-controls + #ea-agent-switcher').isVisible(), 'agent follows the paperclip and shield');
 const [chooser]=await Promise.all([page.waitForEvent('filechooser'),page.getByRole('button',{name:'Attach file(s)',exact:true}).click()]);assert.equal(await chooser.element().getAttribute('id'),'chat-file-input');
 await page.locator('#chat-voice-btn').click();assert.equal(await page.evaluate(()=>window.dictated),true);
 await page.locator('#send-btn').click();assert.equal(await page.evaluate(()=>window.sent),true);
 await page.evaluate(()=>window.ui.setAgentChoice('codex','/fixture'));assert.deepEqual(await page.evaluate(()=>window.__promExternalAgent.fieldForSend('fixture')),{id:'codex',cwd:'/fixture'});assert.deepEqual(await page.evaluate(()=>window.__promExternalAgent.fieldForSend('fixture')),{id:'codex',cwd:'/fixture'},'failed send preserves choice');
 const inputBox=await page.locator('#chat-input').boundingBox(), pickerBox=await page.locator('#ea-agent-switcher').boundingBox();assert.ok(pickerBox.y>=inputBox.y+inputBox.height-2,'agent selector must sit in footer below input, not above');
 await page.screenshot({path:path.join(shots,'desktop-composer-fixture.png')});
 await page.evaluate(()=>window.ui.showExternalAgentRequest({requestId:'q1',kind:'question',agentId:'cursor',sessionId:'fixture',title:'Choose two',detail:{questions:[{id:'q',prompt:'Pick',multi:true,options:[{id:'a',label:'A'},{id:'b',label:'B'}]}]},options:[{id:'answer',label:'Send answer',kind:'answer'}]},'fixture'));
 await page.locator('.ask-dock .ask-opt').nth(0).click();await page.locator('.ask-dock .ask-opt').nth(1).click();await page.locator('[data-ea-option="answer"]').click();await page.waitForTimeout(100);assert.deepEqual(responses.at(-1).answers,{q:['a','b']});
 binding={agentId:'codex',cwd:'/fixture',hasUpstream:true,upstreamMissing:true};await page.evaluate(()=>window.ui.loadSessionBinding('fixture',true));assert.equal(await page.locator('[data-ea-recovery-session="fixture"]').count(),1);await page.evaluate(()=>window.ui.syncExternalAgentRequests('different-chat'));assert.equal(await page.locator('[data-ea-recovery-session="fixture"]').count(),0);binding=null;await page.evaluate(()=>window.ui.loadSessionBinding('fixture',true));
 enabled=false;await page.evaluate(()=>window.ui.loadExternalAgents(true));
 // The toolbar is permanent since #1567. Only the agent picker goes away.
 assert.equal(await page.locator('#ea-agent-switcher').evaluate(el=>el.hidden && !el.childElementCount),true);
 assert.equal(await page.evaluate(()=>window.ui.getAgentChoice().id),'prometheus');
 for(const id of ['send-btn','chat-voice-btn']){
  assert.equal(await page.locator('#'+id).count(),1);
  assert.equal(await page.locator('.ea-minimal-composer > .agent-toggle > #'+id).count(),1);
 }
 enabled=true;const mobile=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});await mobile.goto('http://127.0.0.1:18929/fixture');await mobile.evaluate(async()=>{document.body.classList.add('pm-mobile-active');document.body.innerHTML='<div id="pm-new-chat-context-dock"><button class="pm-new-chat-context-row">Computer: this gateway</button><button class="pm-new-chat-context-row">Chat · Project</button></div><p>Voice mode · Keyboard (existing controls unchanged)</p>';window.ui=await import('/web-ui/src/chat/external-agent-ui.js');window.mob=await import('/web-ui/src/chat/external-agent-mobile.js');window.mob.mountMobileAgentRow(document.getElementById('pm-new-chat-context-dock'));});await mobile.waitForSelector('#pm-new-chat-agent:visible');await mobile.locator('#pm-new-chat-agent').click();await mobile.screenshot({path:path.join(shots,'mobile-agent-sheet-fixture.png')});await mobile.evaluate(()=>window.ui.setAgentChoice('codex','/fixture'));await mobile.evaluate(()=>window.mob.mobileAgentFieldForSend('fixture'));assert.equal(await mobile.evaluate(()=>window.ui.getAgentChoice().id),'codex');
 assert.equal(await mobile.locator('.ea-mobile-model').count(),0); // No replacement model label or composer controls.

 assert.deepEqual(errors,[]);console.log('Browser fixtures PASS: composer actual markup, handlers preserved, toggle-off hides picker and retains native controls, failed-send selection retained, multi-select exact answers, mobile sheet. Not a paired-phone end-to-end test.');
 }finally{await browser.close();server.close();}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
