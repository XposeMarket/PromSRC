import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#cc3311"/></svg>');
const poster = process.env.IMAGE_ACTIONS_POSTER ? await readFile(process.env.IMAGE_ACTIONS_POSTER) : svg;
const name = process.env.IMAGE_ACTIONS_POSTER ? 'Poster.png' : 'Poster.svg';
const caption = 'PR #1000 poster: 999 ivory dots and one red dot.';
const browser = await chromium.launch();
try {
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
  const figure = page.locator('main .prom-inline-figure'), photo = figure.locator('img');
  await photo.evaluate(el => el.decode());
  if (process.env.IMAGE_ACTIONS_SHOT) await figure.screenshot({path:process.env.IMAGE_ACTIONS_SHOT});
  const save = async (host, fileName, bytes) => {
    const [file] = await Promise.all([page.waitForEvent('download'), host.getByRole('button',{name:'Save image',exact:true}).click()]);
    assert.equal(file.suggestedFilename(),fileName); assert.deepEqual(await readFile(await file.path()),bytes);
  };
  const copy = async host => {
    await host.getByRole('button',{name:'Copy image',exact:true}).click();
    await host.getByText('Image copied',{exact:true}).waitFor();
    return page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      const bitmap = await createImageBitmap(await item.getType('image/png'));
      const c = document.createElement('canvas'), ctx = c.getContext('2d'); ctx.drawImage(bitmap,0,0);
      return [bitmap.width,bitmap.height,...ctx.getImageData(0,0,1,1).data];
    });
  };
  await save(figure,name,poster);
  const pasted = await copy(figure);
  assert.deepEqual(pasted.slice(0,2), await photo.evaluate(el=>[el.naturalWidth,el.naturalHeight]));
  assert.equal(await page.locator('dialog[open]').count(),0,'inline actions do not open preview');
  // Electron-only menu also works on plain uploaded images; web keeps its native one.
  assert.equal(await photo.evaluate(el=>el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))),true);
  await page.evaluate(()=>{window.prometheusApp={}; const upload=new Image(); upload.id='upload'; upload.src='/red.svg'; document.querySelector('main').append(upload);});
  await page.locator('#upload').click({button:'right'});
  const menu = page.locator('.prom-image-context:popover-open');
  await save(menu,'red.svg',svg); assert.deepEqual(await copy(menu),[640,400,204,51,17,255]);
  await page.keyboard.press('Escape'); await menu.waitFor({state:'detached'});
  await photo.focus(); await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog',{name:'Image gallery'});
  await save(dialog,name,poster); await page.keyboard.press('Escape'); await dialog.waitFor({state:'detached'});
  await page.evaluate(async () => (await import('/src/cards/gallery-lightbox.js')).openLightbox([{src:'/missing.svg',title:'Missing'},{src:'/red.svg',title:'Red'}]));
  await dialog.getByRole('button',{name:'Save image'}).click(); await dialog.getByText('Couldn’t download this image.').waitFor();
  await dialog.getByRole('button',{name:'Next'}).click();
  assert.deepEqual(await copy(dialog),[640,400,204,51,17,255]); await save(dialog,'red.svg',svg);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined}));
  await dialog.getByRole('button',{name:'Copy image'}).click(); await dialog.getByText('Couldn’t copy this image. Try Save image instead.').waitFor();
  assert.deepEqual(errors,[]);
  console.log(`PASS: ${name} (${poster.length} original bytes) saved from inline + expanded; clipboard PNG ${pasted[0]}×${pasted[1]}; selected SVG converted with exact pixel; failure states; zero page errors`);
} finally { await browser.close(); }
