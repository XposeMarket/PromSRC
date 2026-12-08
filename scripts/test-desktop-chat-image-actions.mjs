import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#cc3311"/></svg>');
const caption = 'PR #1000 poster: 999 ivory dots and one red dot.';

// Last named step, reported with any failure so CI logs say where the run stopped.
let lastStep = 'start';
const step = name => { lastStep = name; };

function reportCiFailure(error) {
  if (!process.env.GITHUB_ACTIONS) return;
  const message = `${error?.message || error} | last step: ${lastStep}`;
  const oneLine = message.replace(/\r\n|\r|\n/g, ' | ').slice(0, 1500);
  console.log(`::error title=desktop-chat-image-actions::${oneLine}`);
}

async function main() {
  const poster = process.env.IMAGE_ACTIONS_POSTER ? await readFile(process.env.IMAGE_ACTIONS_POSTER) : svg;
  const name = process.env.IMAGE_ACTIONS_POSTER ? 'Poster.png' : 'Poster.svg';
  const browser = await chromium.launch();
  try {
    step('open page');
    const page = await browser.newPage({ viewport:{width:900,height:750}, permissions:['clipboard-read','clipboard-write'] });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.route('http://localhost/**', async route => {
      const u = new URL(route.request().url());
      if (u.pathname === '/api/canvas/inline') return route.fulfill({ contentType:name.endsWith('.svg')?'image/svg+xml':'image/png', body:poster });
      if (u.pathname === '/red.svg') return route.fulfill({ contentType:'image/svg+xml', body:svg });
      if (u.pathname === '/missing.svg') return route.fulfill({status:404,body:'missing'});
      if (u.pathname === '/') return route.fulfill({contentType:'text/html',body:`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/src/styles/components.css"><style>body{background:#2d3440;color:#f5f5f5;font:15px system-ui;padding:24px}main{margin:auto;max-width:660px}</style><script src="/purify.js"></script><script src="/vendor/marked/marked.min.js"></script><main id="chat-messages"></main><script type="module">import {renderMd} from '/src/utils.js'; document.querySelector('main').innerHTML=renderMd('![${caption}](milestones/${name})');</script>`});
      const path = u.pathname === '/purify.js' ? 'node_modules/dompurify/dist/purify.min.js' : 'web-ui' + u.pathname;
      await route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/css',body:await readFile(resolve(path))});
    });
    await page.goto('http://localhost/');
    // Desktop handlers load lazily (dynamic import). Wait until they are wired before any click.
    step('wait for image actions to be wired');
    await page.waitForFunction(() => window.__promImageActionsReady === true);
    const figure = page.locator('main .prom-inline-figure'), photo = figure.locator('img');
    await photo.evaluate(el => el.decode());
    await figure.getByRole('button',{name:'Save image',exact:true}).waitFor();
    if (process.env.IMAGE_ACTIONS_SHOT) await figure.screenshot({path:process.env.IMAGE_ACTIONS_SHOT});
    // Inline actions are icon-only buttons: text hidden (font-size 0) but kept for the accessible name,
    // a CSS-mask icon on ::before, a compact square, and a tooltip equal to the name.
    step('inline actions are icons');
    for (const label of ['Save image','Copy image']) {
      const b = figure.getByRole('button',{name:label,exact:true});
      assert.equal(await b.evaluate(el => getComputedStyle(el).fontSize), '0px', `${label} hides its text inline`);
      const mask = await b.evaluate(el => { const s = getComputedStyle(el,'::before'); return s.maskImage || s.webkitMaskImage || 'none'; });
      assert.ok(mask && mask !== 'none', `${label} has a CSS mask icon (${mask})`);
      const box = await b.boundingBox(); assert.ok(box.width <= 32 && box.height <= 32, `${label} is a compact icon button (${box.width}x${box.height})`);
      await b.hover();
      assert.equal(await b.getAttribute('title'), label, `${label} has a tooltip`);
    }


    // Clicks Save and requires a real Playwright download with the exact bytes. On failure, the
    // status line the handler wrote (if any) is included so the cause is visible in CI.
    const save = async (host, fileName, bytes, label) => {
      step(`save ${label}`);
      const button = host.getByRole('button',{name:'Save image',exact:true});
      const download = page.waitForEvent('download');
      download.catch(() => {});
      await button.click();
      const file = await download.catch(async error => {
        const status = await host.locator('[role=status]').first().textContent({timeout:1000}).catch(() => '');
        throw new Error(`no download for ${label}: ${String(error.message).split('\n')[0]}; status text="${status}"`);
      });
      assert.equal(file.suggestedFilename(),fileName); assert.deepEqual(await readFile(await file.path()),bytes);
    };
    const copy = async (host, label) => {
      step(`copy ${label}`);
      await host.getByRole('button',{name:'Copy image',exact:true}).click();
      await host.getByText('Image copied',{exact:true}).waitFor();
      return page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const bitmap = await createImageBitmap(await item.getType('image/png'));
        const c = document.createElement('canvas'), ctx = c.getContext('2d'); ctx.drawImage(bitmap,0,0);
        return [bitmap.width,bitmap.height,...ctx.getImageData(0,0,1,1).data];
      });
    };
    await save(figure,name,poster,'inline figure');
    const pasted = await copy(figure,'inline figure');
    assert.deepEqual(pasted.slice(0,2), await photo.evaluate(el=>[el.naturalWidth,el.naturalHeight]));
    assert.equal(await page.locator('dialog[open]').count(),0,'inline actions do not open preview');
    // Electron-only menu also works on plain uploaded images; web keeps its native one.
    step('web contextmenu stays native');
    assert.equal(await photo.evaluate(el=>el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))),true);
    await page.evaluate(()=>{window.prometheusApp={}; const upload=new Image(); upload.id='upload'; upload.src='/red.svg'; document.querySelector('main').append(upload);});
    step('electron context menu');
    // The Electron menu needs a decoded image (naturalWidth), so wait for it before right-clicking.
    await page.locator('#upload').evaluate(el => el.decode());
    await page.locator('#upload').click({button:'right'});
    const menu = page.locator('.prom-image-context:popover-open');
    // The right-click menu keeps readable text labels next to the icons.
    await menu.getByText('Save image',{exact:true}).waitFor(); await menu.getByText('Copy image',{exact:true}).waitFor();
    assert.notEqual(await menu.getByRole('button',{name:'Save image',exact:true}).evaluate(el => getComputedStyle(el).fontSize), '0px', 'context menu shows readable text');
    await save(menu,'red.svg',svg,'context menu'); assert.deepEqual(await copy(menu,'context menu'),[640,400,204,51,17,255]);
    await page.keyboard.press('Escape'); await menu.waitFor({state:'detached'});
    // Linux and macOS send contextmenu on mousedown (Windows sends it after mouseup), so the menu
    // is opened before the opening gesture's pointerup/mouseup. Replay that order on every platform
    // with trusted mouse input: exactly one contextmenu, sent on mousedown, then the release.
    step('electron context menu, Linux event order');
    const upload = page.locator('#upload');
    await upload.scrollIntoViewIfNeeded();
    const uploadBox = await upload.boundingBox();
    await page.mouse.move(uploadBox.x + uploadBox.width / 2, uploadBox.y + uploadBox.height / 2);
    await upload.evaluate(el => {
      window.__linuxOrderContextmenuSent = false;
      el.addEventListener('mousedown', e => {
        if (e.button !== 2) return;
        window.__linuxOrderContextmenuSent = true;
        el.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, cancelable:true, button:2, clientX:e.clientX, clientY:e.clientY}));
      }, {capture:true, once:true});
      // Drop the trusted contextmenu that Windows sends after mouseup, so only the Linux-order one is seen.
      const dropTrusted = e => { if (!e.isTrusted) return; e.stopImmediatePropagation(); window.removeEventListener('contextmenu', dropTrusted, true); };
      window.addEventListener('contextmenu', dropTrusted, true);
    });
    await page.mouse.down({button:'right'});
    await page.mouse.up({button:'right'});
    assert.equal(await page.evaluate(() => window.__linuxOrderContextmenuSent), true, 'mousedown did not reach the upload image');
    const linuxMenu = page.locator('.prom-image-context:popover-open');
    await linuxMenu.waitFor();
    await page.waitForTimeout(200); // a light dismiss on the trailing mouseup would have fired by now
    assert.equal(await linuxMenu.count(), 1, 'menu closed on the release of the gesture that opened it');
    await save(linuxMenu,'red.svg',svg,'context menu, Linux order');
    await page.keyboard.press('Escape'); await linuxMenu.waitFor({state:'detached'});

    step('expanded lightbox');
    await photo.focus(); await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog',{name:'Image gallery'});
    await save(dialog,name,poster,'lightbox'); await page.keyboard.press('Escape'); await dialog.waitFor({state:'detached'});
    await page.evaluate(async () => (await import('/src/cards/gallery-lightbox.js')).openLightbox([{src:'/missing.svg',title:'Missing'},{src:'/red.svg',title:'Red'}]));
    step('lightbox failure state');
    await dialog.getByRole('button',{name:'Save image'}).click(); await dialog.getByText('Couldn’t download this image.').waitFor();
    await dialog.getByRole('button',{name:'Next'}).click();
    assert.deepEqual(await copy(dialog,'lightbox red'),[640,400,204,51,17,255]); await save(dialog,'red.svg',svg,'lightbox red');
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined}));
    step('clipboard unavailable state');
    await dialog.getByRole('button',{name:'Copy image'}).click(); await dialog.getByText('Couldn’t copy this image. Try Save image instead.').waitFor();
    assert.deepEqual(errors,[]);
    console.log(`PASS: ${name} (${poster.length} original bytes) saved from inline + expanded; clipboard PNG ${pasted[0]}×${pasted[1]}; selected SVG converted with exact pixel; failure states; zero page errors`);
  } finally { await browser.close(); }
}

try {
  await main();
} catch (error) {
  reportCiFailure(error);
  throw error;
}
