import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// Use the desktop shell and real click/render path, but never a live gateway.
const root = path.resolve(process.env.READ_TEST_UI || 'web-ui');
const base = 'http://localhost:38137';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'});
  await page.addInitScript(()=>{
    if (window !== window.top) return;
    window.readTestErrors=[];
    window.addEventListener('error',e=>{if(e.message) window.readTestErrors.push(e.message);});
    window.addEventListener('unhandledrejection',e=>window.readTestErrors.push(String(e.reason)));
  });
  let release, requests = 0;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route('**/*', async route => {
    const {origin,pathname:p} = new URL(route.request().url());
    if (origin !== base) return route.abort();
    // Embedded panels aren't part of this test; do not boot another app in a sandboxed iframe.
    if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) return route.fulfill({contentType:'text/html',body:'<!doctype html>'});
    if (p.startsWith('/api/sessions/read-test-')) {
      requests++;
      await hold;
      return route.fulfill({status:503,json:{error:'fixture offline'}}).catch(()=>{});
    }
    if (p.startsWith('/api/')) return route.fulfill({json:{success:true,authenticated:true,accountRequired:false,nextStep:'done',modelConnected:true,sessions:[],tasks:[],projects:[],items:[]}});
    const file = path.join(root,p === '/' ? 'index.html' : p);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({path:file}) : route.fulfill({status:404});
  });
  await page.goto(base+'/?desktop=1',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>typeof window.openSession==='function' && typeof window.renderSessionsList==='function');
  await page.evaluate(()=>{
    window.setMode('chat');
    const now = Date.now();
    for (const key of ['cached','other','empty']) window.chatSessions.unshift({id:'read-test-'+key,title:'Read test: '+key,history:key==='empty'?[]:[{role:'assistant',content:'Cached reply for '+key,timestamp:now}],createdAt:now,updatedAt:now,processLog:[],unread:true});
    window.renderSessionsList();
  });
  const card = key => page.locator(`#jobs-list [data-session-id="read-test-${key}"]`).first();
  const unread = key => card(key).locator('.session-unread-dot').count();
  assert.equal(await unread('cached'),1);
  const open = async key => card(key).evaluate(el=>{window.readTestClick=performance.now();el.click();});
  await page.evaluate(()=>{
    const list=document.querySelector('#jobs-list');
    const observer=new MutationObserver(()=>{
      const row=list.querySelector('[data-session-id="read-test-cached"]');
      if (row && !row.querySelector('.session-unread-dot')) {window.readTestElapsed=performance.now()-window.readTestClick;observer.disconnect();}
    });
    observer.observe(list,{subtree:true,childList:true});
  });
  await open('cached');
  await page.locator('#chat-messages [data-chat-message-index]').filter({hasText:'Cached reply for cached'}).first().waitFor();
  await page.waitForFunction(()=>!document.querySelector('#jobs-list [data-session-id="read-test-cached"] .session-unread-dot'),{},{timeout:2000});
  console.log('Click to observed read dot cleared (instrumented desktop, ms):',Math.round(await page.evaluate(()=>window.readTestElapsed)));
  assert.ok(requests>0,'history request still pending');
  assert.equal(await unread('other'),1);
  if (process.env.READ_TEST_SHOT) await page.screenshot({path:process.env.READ_TEST_SHOT});
  // Simulate the unread write made on turn completion, then repaint via the real renderer.
  await page.evaluate(()=>{window.chatSessions.find(s=>s.id==='read-test-cached').unread=true;window.renderChatMessages();});
  assert.equal(await page.evaluate(()=>window.chatSessions.find(s=>s.id==='read-test-cached').unread),false);
  await open('empty');
  await page.locator('.chat-session-load-notice--loading').first().waitFor();
  assert.equal(await unread('empty'),1,'selection alone must not consume an empty loading stub');
  release();
  await page.locator('.chat-session-load-notice--error').first().waitFor();
  assert.equal(await unread('empty'),1,'failed empty chat must stay unread');
  assert.equal(await unread('other'),1,'background chat must stay unread');
  assert.deepEqual(await page.evaluate(()=>window.readTestErrors),[]);
} finally { await browser.close(); }
console.log('Desktop visible-chat read regression passed.');
