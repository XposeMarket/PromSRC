// Replay the recorded provider counts through the desktop popover and production handlers.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readPageSource } from './lib/page-source.cjs';
const read = file => readPageSource(new URL('../' + file, import.meta.url));
const source = read('web-ui/src/pages/ChatPage.js');
const handlers = source.slice(source.indexOf('async function fetchJsonWithTimeout'), source.indexOf('function toggleVoiceSettingsPopover'));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ locale: 'en-US' });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.route('http://fixture.test/', r => r.fulfill({contentType:'text/html',body:'<!doctype html><body>'}));
  await page.goto('http://fixture.test/');
  await page.evaluate(html => {
    const shell = new DOMParser().parseFromString(html, 'text/html');
    for (const id of ['chat-context-window-btn', 'chat-context-window-popover']) document.body.append(shell.getElementById(id));
  }, read('web-ui/index.html'));
  await page.addStyleTag({content:read('web-ui/src/styles/components.css').replace(/^@import[^;]*;/gm,'')+'\n:root{--accent:#75baff;--text:#eee;--muted:#aaa;} .chat-context-window-popover {position:static;background:#303030;color:#eee;font:14px system-ui;}'});
  for (const file of ['context-window-value.js','chat-context-formatters.js']) await page.addScriptTag({content:read('web-ui/src/'+file).replace(/^export /gm, '')});
  await page.addScriptTag({content:`const escHtml = s => String(s);\n${handlers}`});
  const observed = await page.evaluate(async () => {
    window.activeChatSessionId = 'a'; window._activeProvider = 'fixture';
    let count = 87542, reported = true, limits = 0, pressureReads = 0, releaseLimits, delayA = false, releaseA, fail = false;
    const ok = data => ({ok:true,json:async () => data});
    window.fetch = async path => {
      if (path === '/api/usage/limits') { limits++; return new Promise(r => {releaseLimits = () => r(ok({providers:[{provider:'fixture', windows:[{label:'Weekly',used_percent:18}]}]}));}); }
      if (path.endsWith('/context-pressure')) {pressureReads++; return ok({pressureTokens:443000,contextWindowTokens:272000});}
      const sid = path.split('/')[3];
      const response = ok({success:true,sessionId:sid,currentStateTokens:count,contextWindowTokens:272000,currentState:{latestProviderReportedInputTokens:reported ? count : 0}});
      if (delayA && sid === 'a') return new Promise(r => {releaseA = () => r(response);});
      return fail ? {ok:false} : response;
    };
    const refresh = () => refreshChatContextWindow({force:true});
    const label = () => document.querySelector('#chat-context-window-total').textContent;
    const readout = () => [label(), document.querySelector('#chat-context-window-fill').style.width,document.querySelector('#chat-context-window-btn').style.getPropertyValue('--chat-context-window-deg')];
    await refresh(); const warm = limits;
    document.querySelector('#chat-context-window-btn').click();
    const pending = refreshChatContextPlanUsage();releaseLimits();await pending;
    const samples = [readout()];
    for (let i=0;i<12;i++) {recordChatContextWindowToolResult({telemetry:{resultTokens:443000+i*1000}},'a'); await refresh(); samples.push(readout());}
    count=89098; await refresh(); const movement=readout(); document.querySelector('#chat-context-window-popover').hidden=false;
    const tip=document.querySelector('#chat-context-window-btn').title;
    fail=true; await refresh(); const retained=readout(); fail=false;
    delayA=true; const late=refresh(); window.activeChatSessionId='b';count=42000;await refresh();releaseA();await late;const switched=label();
    recordChatContextWindowToolResult({telemetry:{resultTokens:1e6}},'a');const afterBackground=label();
    count=19500;await refresh();const decrease=label();count=280000;await refresh();const overflow=readout();
    count=25000;reported=false;await refresh(); const estimate=label();
    delayA=false; window.activeChatSessionId='a';count=89098;reported=true;fail=true;await refresh();const cached=label();
    window.activeChatSessionId='empty';await refresh(); const unavailable=readout();
    window.activeChatSessionId='a'; fail=false;await refresh();
    return {samples,movement,tip,retained,switched,afterBackground,decrease,overflow,estimate,cached,unavailable,warm,limits,pressureReads,plan:document.querySelector('#chat-context-window-plan-body').textContent.trim()};
  });
  for (const s of observed.samples) assert.deepEqual(s,['87.5k / 272k (32%)','32.2%','116deg']);
  assert.deepEqual(observed.movement,['89.1k / 272k (33%)','32.8%','118deg']); assert.deepEqual(observed.retained,observed.movement);
  assert.match(observed.tip,/89,098 \/ 272,000 tokens \(provider-reported input\)/);
  assert.equal(observed.switched,'42.0k / 272k (15%)'); assert.equal(observed.afterBackground,observed.switched);
  assert.equal(observed.decrease,'19.5k / 272k (7%)');assert.deepEqual(observed.overflow,['280k / 272k (103%) · 8.0k over','100%','360deg']);
  assert.equal(observed.estimate,'~25.0k / 272k (9%)');assert.equal(observed.cached,observed.movement[0]);assert.deepEqual(observed.unavailable,['Unavailable','0%','0deg']);
  assert.equal(observed.warm,1);assert.equal(observed.limits,1);assert.match(observed.plan,/82% left/);assert.equal(observed.pressureReads,0);assert.deepEqual(errors,[]);
  if (process.env.POPOVER_SCREENSHOT) await page.locator('#chat-context-window-popover').screenshot({path:process.env.POPOVER_SCREENSHOT});
  console.log('Desktop context replay passed:',observed.samples.length,'stable samples;',observed.movement,observed.tip,'; no pressure requests or page errors');
} finally { await browser.close(); }
