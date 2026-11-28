// Real Chromium, desktop popover DOM + production handlers, controlled gateway responses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const source = read('web-ui/src/pages/ChatPage.js');
const handlers = source.slice(source.indexOf('async function fetchJsonWithTimeout'), source.indexOf('function toggleVoiceSettingsPopover'));
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.evaluate(html => {
    const shell = new DOMParser().parseFromString(html, 'text/html');
    for (const id of ['chat-context-window-btn', 'chat-context-window-popover']) document.body.append(shell.getElementById(id));
  }, read('web-ui/index.html'));
  await page.addStyleTag({content: read('web-ui/src/styles/components.css') + '\n.chat-context-window-popover {position:static;background:#292929;color:#eee;font:14px system-ui;}'});
  await page.addScriptTag({content: read('web-ui/src/context-window-value.js').replace(/^export /gm, '')});
  await page.addScriptTag({content: `const escHtml = s => String(s); const formatContextTokenCount = n => String(n);\n${handlers}`});
  const result = await page.evaluate(async () => {
    window.activeChatSessionId = 'a'; window._activeProvider = 'fixture';
    let release, old, delayA = false, limits = 0, pressure = 190400;
    const ok = data => ({ok:true,json:async () => data});
    window.fetch = async path => {
      if (path === '/api/usage/limits') { limits++; return new Promise(r => {release = () => r(ok({providers:[{provider:'fixture', windows:[{label:'Weekly',used_percent:18}]}]}));}); }
      if (delayA && path.includes('/a/context-pressure')) return new Promise(r => {old = () => r(ok({pressureTokens:999999,contextWindowTokens:200000}));});
      return ok(path.endsWith('pressure') ? {pressureTokens:pressure,contextWindowTokens:200000} : {currentStateTokens:35400,contextWindowTokens:128000,contextUsage:{usedTokens:35400,percent:28}});
    };
    const label = () => document.querySelector('#chat-context-window-total').textContent;
    const plan = () => document.querySelector('#chat-context-window-plan-body').textContent.trim();
    await refreshChatContextWindow(); // warm while closed
    const warmBeforeClick = limits;
    document.querySelector('#chat-context-window-btn').click();
    const cold = plan(); const pending = refreshChatContextPlanUsage(); release(); await pending;
    const initial = label(); const ready = plan();
    await refreshChatContextPlanUsage();
    delayA = true; await new Promise(r => setTimeout(r,0));
    const late = refreshChatContextWindow({force:true});
    window.activeChatSessionId = 'b'; pressure = 42000;
    await refreshChatContextWindow({force:true}); old(); await late;
    const switched = label(); pressure = 39000; await refreshChatContextWindow({force:true});
    return {warmBeforeClick,limits,cold,ready,initial,switched,compacted:label()};
  });
  assert.equal(result.warmBeforeClick,1); assert.equal(result.limits,1);
  assert.match(result.cold,/Loading plan/); assert.match(result.ready,/82% left/);
  assert.equal(result.initial,'190400 / 200000 (95%)');
  assert.equal(result.switched,'42000 / 200000 (21%)'); assert.equal(result.compacted,'39000 / 200000 (20%)');
  if (process.env.POPOVER_SCREENSHOT) await page.locator('#chat-context-window-popover').screenshot({path:process.env.POPOVER_SCREENSHOT});
  console.log('Desktop context popover passed:',result);
} finally { await browser.close(); }
