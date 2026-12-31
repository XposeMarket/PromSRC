// Exercise the production connections page, catalog and editor without a paired PC.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { webkit } from 'playwright';
const browser = await webkit.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const home = 'https://phone.example';
  const pageHtml = '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles/mobile.css"><body class="pm-mobile-active"><div id="page" class="pm-page"></div>';
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== home) return r.fulfill({json:{}});
    if (u.pathname === '/') return r.fulfill({contentType:'text/html',body:pageHtml});
    if (u.pathname.startsWith('/src/')) {
      const file = `web-ui${u.pathname}`;
      if (fs.existsSync(file)) return r.fulfill({path:file, contentType:file.endsWith('.css')?'text/css':file.endsWith('.js')?'text/javascript':undefined});
    }
    return r.fulfill({json:u.pathname === '/api/computers' ? {enabled:false,computers:[]} : {}});
  });
  const mount = async () => page.evaluate(async () => {
    const c = window.catalog = await import('/src/mobile/mobile-gateway-catalog.js');
    c.upsertGateway({gatewayId:'legacy:test',name:'Office PC',origin:'https://office.example',platform:'Windows'});
    c.upsertGateway({gatewayId:'home',name:'Home PC',origin:'https://home.example',platform:'Windows'});
    const {renderMobileGatewaysPage} = await import('/src/mobile/mobile-gateways-page.js');
    await renderMobileGatewaysPage(document.querySelector('#page'), {});
    c.updateGatewayStatus('legacy:test',{status:'online',lastError:''}); c.updateGatewayStatus('home',{status:'offline',lastError:''});
  });
  await page.goto(home); await mount();
  const open = (name) => page.locator('button.step-main').filter({hasText:name}).tap();
  await open('Office PC');
  const rename = page.getByRole('button',{name:'Rename Office PC'});
  await rename.tap();
  const dialog = page.getByRole('dialog'), input = dialog.locator('input');
  assert.deepEqual(await input.evaluate(i => [i.value,i.selectionStart,i.selectionEnd,document.activeElement===i]),['Office PC',9,9,true]);
  const box = await dialog.boundingBox(); assert.ok(Math.abs(box.y + box.height / 2 - 422) < 3);
  if (process.env.PC_RENAME_SCREENSHOT) { fs.mkdirSync(path.dirname(process.env.PC_RENAME_SCREENSHOT),{recursive:true}); await page.screenshot({path:process.env.PC_RENAME_SCREENSHOT}); }
  await input.fill('Studio PC');
  // Resizing emulates the keyboard occlusion, not a physical iOS keyboard.
  await page.setViewportSize({width:390,height:508}); await page.waitForSelector('.pm-pc-rename.is-docked');
  const dock = await dialog.boundingBox(); assert.ok(Math.abs(dock.y + dock.height - 500) < 3);
  await page.touchscreen.tap(4,5); assert.equal(await input.evaluate(i=>document.activeElement===i),false); assert.equal(await input.inputValue(),'Studio PC');
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>catalog.upsertGateway({gatewayId:'stable',origin:'https://office.example',name:'Office PC'}));
  assert.equal(await input.inputValue(),'Studio PC');
  await page.evaluate(()=>{window.oldSetItem=Storage.prototype.setItem; Storage.prototype.setItem=()=>{throw new Error('storage blocked')};});
  await dialog.getByText('Save',{exact:true}).tap(); assert.match(await dialog.getByRole('alert').innerText(),/could not save/i);
  await page.evaluate(()=>{Storage.prototype.setItem=window.oldSetItem});
  await dialog.getByText('Save',{exact:true}).tap(); await page.getByRole('heading',{name:'Studio PC'}).waitFor();
  await page.reload();
  assert.deepEqual(await page.evaluate(async()=>{const c=await import('/src/mobile/mobile-gateway-catalog.js'), g=c.getGateway('stable'); return [g.name,c.gatewayDisplayName(g)];}),['Office PC','Studio PC']);
  await mount(); await open('Studio PC'); await page.getByRole('button',{name:'Rename Studio PC'}).tap(); await input.fill('Not saved'); await dialog.getByText('Cancel',{exact:true}).tap();
  assert.equal(await page.getByRole('heading',{name:'Studio PC'}).count(),1);
  await page.evaluate(()=>{catalog.forgetGateway('legacy:test');catalog.upsertGateway({gatewayId:'legacy:test',origin:'https://office.example',name:'Office PC'});});
  await page.locator('.step-title, .pm-title').filter({hasText:/^Office PC$/}).first().waitFor();
  assert.deepEqual(errors,[]); console.log('PASS: real mobile connections page in WebKit: caret, center/dock, backdrop, draft through migration, failed/retried Save, reload, Cancel and Forget.');
} finally { await browser.close(); }
