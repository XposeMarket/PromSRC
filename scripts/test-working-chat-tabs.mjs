import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// Real shell and desktop WS handler, synthetic gateway workload. Timings are diagnostics,
// not CI pass criteria; subscription count, freshness, isolation and draft integrity are.
const root = path.resolve(process.env.WORKING_TABS_UI || 'web-ui');
const origin = 'http://working-tabs.test';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.route('**/*', route => {
    const { origin: o, pathname: p } = new URL(route.request().url());
    if (o !== origin) return route.abort();
    if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (p.startsWith('/api/')) return route.fulfill({ json: { authenticated: true, success: true, accountRequired: false, nextStep: 'done', modelConnected: true, sessions: [], tasks: [], items: [], projects: [] } });
    const file = path.join(root, p === '/' ? 'index.html' : p);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(text) {
      try { const msg = JSON.parse(text); if (msg.type === 'focus_sessions') window.subscribed = msg.sessionIds; } catch {}
      return send.call(this, text);
    };
  });
  await page.goto(origin + '/?desktop=1', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.openSession === 'function' && window.ws?.readyState === 1);
  await page.evaluate(async () => {
    window.setMode('chat');
    await window.ensureMultiChatWorkspace?.();
    await import('/src/features/chat/multi-chat-workspace-v2.js');
    const { wsEventBus } = await import('/src/ws.js');
    window.frame = msg => wsEventBus._dispatch(msg);
    for (let i = 0; i < 4; ++i) {
      const history = Array.from({ length: 32 }, (_, n) => ({ role: n % 2 ? 'ai' : 'user', content: `History ${i}/${n}`, timestamp: Date.now() - 5000 + n }));
      window.chatSessions.unshift({ id: `work-${i}`, title: `Working thread ${i}`, history, processLog: [], createdAt: Date.now(), updatedAt: Date.now() });
    }
    window.openSession('work-0');
  });
  await page.getByText('History 0/30', { exact: true }).first().waitFor();
  const input = page.locator('#chat-input');
  const rows = [];
  for (const mode of ['single', 'tabs', 'split']) {
    if (mode === 'tabs') {
      for (const i of [1, 2, 3, 0]) {
        await page.evaluate(i => window.__PROM_MULTI_CHAT_WORKSPACE.openInNewTab('work-' + i), i);
        await page.waitForFunction(i => window.activeChatSessionId === 'work-' + i, i);
      }
      assert.equal(await page.locator('.prom-multi-chat-tab[data-session-id^="work-"]').count(), 4);
    }
    if (mode === 'split') {
      await page.evaluate(() => window.__PROM_MULTI_CHAT_WORKSPACE.openSide('work-1'));
      await page.locator('#side-chat-messages').waitFor();
      await page.getByText('History 1/30', { exact: true }).first().waitFor();
    }
    await input.fill('');
    await page.evaluate(mode => {
      const p = window.probe = { frames: [], inputs: [], ticks: 0, active: true };
      let last;
      const raf = t => { if (!p.active) return; if (last) p.frames.push(t-last); last=t; requestAnimationFrame(raf); };
      requestAnimationFrame(raf);
      const measure = () => { const now = performance.now(); requestAnimationFrame(() => p.inputs.push(performance.now()-now)); };
      const el=document.querySelector('#chat-input'); el.addEventListener('input', measure); p.stop = () => { p.active=false; clearInterval(p.timer); el.removeEventListener('input', measure); };
      // Only subscribed sessions receive tokens; background sessions get cheap activity signals.
      if (mode === 'split') window.frame({ type: 'session_stream_snapshot', sessionId: 'work-1', turnId: 'stream-1', seq: 1, text: 'Right-prefix.' });
      p.timer=setInterval(() => {
        const n=++p.ticks;
        for (let i=0;i<(mode==='single'?1:4);i++) {
          const sessionId='work-'+i;
          if (window.subscribed?.includes(sessionId)) window.frame({ type:'main_chat_stream_event', sessionId, event:'token', data:{text:` ${mode}-${i}-${n}.`} });
          else if (n===1 || n%10===0) window.frame({type:'session_activity',sessionId,state:'running'});
        }
      },70);
    }, mode);
    const draft = 'Typing in the foreground while threads keep working.';
    await input.pressSequentially(draft, { delay: 18 });
    await page.waitForFunction(() => window.probe.ticks >= 22);
    await page.evaluate(() => window.probe.stop());
    await page.waitForTimeout(400);
    assert.equal(await input.inputValue(), draft);
    const row = await page.evaluate(mode => {
      const p=window.probe, pct=(a,q)=>Math.round([...a].sort((a,b)=>a-b)[Math.floor((a.length-1)*q)]);
      const left=(document.querySelector('.side-chat-main-messages')||document.querySelector('#chat-messages')).textContent;
      const right=document.querySelector('#side-chat-messages')?.textContent || '';
      return { mode, focus:window.subscribed, frames:p.frames.length, frameP95:pct(p.frames,.95), worstFrame:pct(p.frames,1), inputToFrameP95:pct(p.inputs,.95), leftFresh:left.includes(`${mode}-0-${p.ticks}.`), rightFresh:right.includes(`split-1-${p.ticks}.`), prefix:right.includes('Right-prefix.'), mixed:left.includes('split-1-')||right.includes('split-0-') };
    },mode);
    rows.push(row); console.log(JSON.stringify(row));
    if (mode==='split' && process.env.WORKING_TABS_SHOT) await page.screenshot({path:process.env.WORKING_TABS_SHOT});
  }
  await page.evaluate(() => window.__PROM_MULTI_CHAT_WORKSPACE.closeSide());
  assert.deepEqual(await page.evaluate(()=>window.subscribed), ['work-0']);
  // Locally initiated chats keep receiving SSE even when their tabs are hidden.
  // Exercise the real send/reader path (not just the gateway WS focus contract).
  await page.evaluate(() => {
    const original = window.fetch; window.localWriters = {};
    window.fetch = function(url, opts) {
      if (String(url) !== '/api/chat' || opts?.method !== 'POST') return original.apply(this, arguments);
      const sid = JSON.parse(opts.body).sessionId;
      return Promise.resolve(new Response(new ReadableStream({start(c) { window.localWriters[sid] = c; }}), {headers:{'Content-Type':'text/event-stream'}}));
    };
    for (let i=0;i<3;i++) window.chatSessions.unshift({id:'local-'+i,title:'Local '+i,history:[],processLog:[],createdAt:Date.now(),updatedAt:Date.now()});
  });
  for (const i of [1,2,0]) {
    await page.evaluate(i => { window.__PROM_MULTI_CHAT_WORKSPACE.openInNewTab('local-'+i); }, i);
    await page.waitForFunction(i => window.activeChatSessionId==='local-'+i,i);
    await page.evaluate(i => { void window.sendChat({text:'Test local '+i}); },i);
    await page.waitForFunction(i => !!window.localWriters['local-'+i], i,{timeout:7000});
  }
  const burst = (ids, label) => page.evaluate(async ({ids,label}) => {
    const diag=window.__PROM_CHAT_STREAM_DIAGNOSTICS, before=diag.scheduled;
    for (let n=0;n<12;n++) for(const i of ids) window.localWriters['local-'+i].enqueue(new TextEncoder().encode('data: '+JSON.stringify({type:'token',text:` ${label}-${i}-${n}.`})+'\n\n'));
    await new Promise(resolve=>setTimeout(resolve,0));
    return diag.scheduled-before;
  },{ids,label});
  const hiddenSchedules=await burst([1,2],'hidden');
  await page.waitForFunction(()=>[1,2].every(i=>window._sessionStreamState['local-'+i]?.streamingAIText?.includes('hidden-'+i+'-11.')));
  await page.evaluate(()=>window.__PROM_MULTI_CHAT_WORKSPACE.openSide('local-1'));
  await page.locator('#side-chat-messages').waitFor();
  await burst([0,1,2],'live');
  await page.waitForFunction(()=>document.querySelector('.side-chat-main-messages')?.textContent.includes('live-0-11.') && document.querySelector('#side-chat-messages')?.textContent.includes('live-1-11.'));
  assert.ok(await page.locator('#side-chat-messages').textContent().then(t=>t.includes('hidden-1-11.') && !t.includes('live-2-')));
  console.log(JSON.stringify({localSseThreads:3,hiddenTokens:24,hiddenSchedules}));
  assert.equal(hiddenSchedules,0,'hidden local tokens must not enqueue paint callbacks');
  assert.deepEqual(errors, []);
  for (const row of rows) { assert.deepEqual(row.focus,row.mode==='split'?['work-0','work-1']:['work-0']); assert.ok(row.leftFresh && !row.mixed); }
  assert.ok(rows[2].rightFresh && rows[2].prefix, 'right pane receives the in-flight prefix and subsequent live tokens');
} finally { await browser.close(); }
