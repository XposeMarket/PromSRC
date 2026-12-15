import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve('web-ui');
const html=fs.readFileSync(path.join(root,'index.html'),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
const browser=await chromium.launch();
try {
 for(const width of [390,1280]) {
  const page=await browser.newPage({viewport:{width,height:844}});page.setDefaultTimeout(5000);
  const writes=[];
  await page.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin!=='http://fixture.test')return r.abort();
    if(url.pathname==='/')return r.fulfill({contentType:'text/html',body:html});
    if(url.pathname.startsWith('/api/')){
      if(r.request().method()!=='GET')writes.push(url.pathname);
      return r.fulfill({json:{session:{busyComposerMode:'queue',autoSettle:{afterDays:14}}}});
    }
    const file=path.join(root,url.pathname);
    return file.startsWith(root+path.sep)&&fs.existsSync(file)?r.fulfill({path:file}):r.abort();
  });
  await page.goto('http://fixture.test/');
  await page.evaluate(async()=>{
    document.body.classList.remove('auth-pending');document.querySelector('#prometheus-auth-gate')?.remove();
    await import('/src/pages/SettingsPage.js');
    document.querySelector('#settings-modal').style.display='flex';
    const nav=await import('/src/settings/settings-mobile-nav.js');nav.initSettingsMobileNav({startOnHome:false});
    window.setSettingsTab('system'); await window.loadAutoSettleSettings();
  });
  const select=page.locator('#settings-busy-composer-mode');await select.focus();await select.press('s');assert.equal(await select.inputValue(),'steer');
  await page.locator('.sk-savebar:visible').waitFor();
  if(width===390){await page.locator('.smh-back').click();assert.equal(await page.locator('#settings-modal.smh-page').count(),1,'Back must retain edits');}
  await page.evaluate(()=>{window.setSettingsTab('appearance');window.closeSettings()});
  assert.equal(await page.evaluate(()=>window.settingsTab),'system');assert.equal(await select.inputValue(),'steer');
  assert.equal(await page.locator('.sk-savebar:visible').count(),1);
  await page.locator('[data-savebar=discard]').click();await page.locator('.sk-savebar').waitFor({state:'hidden'});
  assert.equal(await select.inputValue(),'queue');assert.deepEqual(writes,[]);
  await page.evaluate(()=>window.setSettingsTab('appearance'));assert.equal(await page.evaluate(()=>window.settingsTab),'appearance');
  await page.close();
 }
} finally {await browser.close()}
console.log('PASS unsaved tab, close, phone Back, discard and clean navigation without writes');
