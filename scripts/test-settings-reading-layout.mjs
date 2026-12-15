import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(`<div id="settings-modal" class="settings-surface"><div class="settings-page-card"><aside class="settings-page-sidebar"></aside><main class="settings-page-main"><div class="settings-row"><div class="settings-row-copy"><label class="settings-row-label">When I send a message</label><div class="settings-row-help">Keep it queued for the next turn, or send it immediately.</div></div><select class="settings-row-select"><option>Keep queued (default)</option></select></div><div class="sk-savebar"><div class="sk-savebar-text"><b>1 change</b><span>Save or discard before leaving this page.</span></div><button class="sk-btn">Discard</button><button class="sk-btn">Save</button></div></main></div></div>`);
  for (const file of ['settings','settings-kit','settings-interior-rhythm']) await page.addStyleTag({content:fs.readFileSync(`web-ui/src/styles/${file}.css`,'utf8')});
  for (const width of [1440,390,320]) {
    await page.setViewportSize({width,height:844});
    const metrics = await page.evaluate(()=>{
      const el = selector=>document.querySelector(selector);
      const size = selector=>parseFloat(getComputedStyle(el(selector)).fontSize);
      const detail = el('.sk-savebar-text span');
      return {label:size('.settings-row-label'),help:size('.settings-row-help'),wrap:getComputedStyle(detail).whiteSpace,edge:el('select').getBoundingClientRect().right,save:el('button:last-child').getBoundingClientRect().right};
    });
    assert.ok(metrics.label>metrics.help && metrics.help>=12,JSON.stringify(metrics));
    assert.ok(metrics.edge<=width && metrics.save<=width,JSON.stringify(metrics));
    if(width<760) assert.notEqual(metrics.wrap,'nowrap');
  }
} finally { await browser.close(); }
console.log('PASS Settings label hierarchy, mobile wrapping and action bounds');
