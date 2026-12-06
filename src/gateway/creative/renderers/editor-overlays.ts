import fs from 'node:fs';
import path from 'node:path';
import { launchCreativeChromium } from '../playwright-runtime';
import type { CreativeComposition } from '../contracts';

/** Use the editor's actual Canvas renderer for titles, stills, filters, masks and captions. No gateway credentials or external network access in this browser. */
export async function renderEditorOverlay(comp: CreativeComposition, workspace: string, dir: string): Promise<string | null> {
  const scene = comp.meta?.editorScene;
  if (!scene || !(scene.elements?.some((e: any) => e.type !== 'audio') || scene.captions?.length)) return null;
  const root = path.resolve(__dirname, '../../../..');
  const source = ['web-ui/src', 'generated/public-web-ui/static', 'web-ui/static'].map(p => path.join(root,p)).find(p => fs.existsSync(path.join(p,'components/creative/editor/preview/renderer.js')));
  if (!source) throw new Error('Editor renderer assets are not installed. Rebuild the web UI.');
  const vendor = path.join(root,'node_modules/@chenglou/pretext/dist');
  const origin = 'http://editor-render.invalid';
  function inside(base: string, name: string) {
    const file = fs.realpathSync(path.resolve(base, name));
    const rel = path.relative(fs.realpathSync(base),file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Editor media is outside the workspace.');
    return file;
  }
  const browser = await launchCreativeChromium(require('playwright'));
  try {
    const page = await browser.newPage({serviceWorkers:'block'});
    const errors: string[] = [];
    await page.route('**/*', async (route: any) => {
      const u = new URL(route.request().url());
      try {
        if (u.origin !== origin) throw new Error('Import remote media into the workspace before exporting.');
        if (u.pathname === '/') return await route.fulfill({contentType:'text/html',body:'<!doctype html><canvas></canvas>'});
        const name = u.searchParams.get('path') || '';
        if (u.pathname === '/api/canvas/inline' && /\.(png|jpe?g|webp|avif|gif|bmp|mp4|mov|webm|m4v)$/i.test(name)) return await route.fulfill({path:inside(workspace,name)});
        if (!u.pathname.endsWith('.js')) throw new Error('Unsupported editor asset.');
        const isVendor = u.pathname.startsWith('/vendor/pretext/');
        if (!isVendor && !u.pathname.startsWith('/components/creative/')) throw new Error('Unknown editor module.');
        await route.fulfill({contentType:'application/javascript',path:inside(isVendor ? vendor : source, isVendor ? u.pathname.slice(16) : u.pathname.slice(1))});
      } catch (e) { errors.push(String(e)); await route.abort(); }
    });
    await page.goto(origin);
    await page.addScriptTag({type:'module',content:`import {drawSceneToContext} from '/components/creative/editor/preview/renderer.js'; window.drawEditorFrame = drawSceneToContext;`});
    await page.waitForFunction('!!window.drawEditorFrame',null,{timeout:10000}).catch(() => {throw new Error(errors[0] || 'Could not load the editor frame renderer.');});
    await page.evaluate(({doc,width,height}: any) => {
      const w = globalThis as any;
      w.editDoc = doc;
      const canvas = w.document.querySelector('canvas');
      canvas.width=width; canvas.height=height;
      const scale=Math.min(width/doc.width,height/doc.height);
      w.editFit={scale,panX:(width-doc.width*scale)/2,panY:(height-doc.height*scale)/2};
    }, {doc:{...scene,width:scene.width || comp.width,height:scene.height || comp.height},width:comp.width,height:comp.height});
    const folder = path.join(dir,'overlays'); fs.mkdirSync(folder);
    const count = Math.ceil(comp.durationMs * comp.frameRate / 1000);
    for (let i=0;i<count;i++) {
      const png = await page.evaluate(async (ms: number) => {
        const w = globalThis as any, canvas = w.document.querySelector('canvas');
        const ctx = canvas.getContext('2d'); ctx.clearRect(0,0,canvas.width,canvas.height);
        await w.drawEditorFrame(ctx,w.editDoc,ms,w.editFit,{transparent:true,awaitMedia:true});
        return canvas.toDataURL('image/png').split(',')[1];
      }, i*1000/comp.frameRate);
      if (errors.length) throw new Error(errors[0]);
      fs.writeFileSync(path.join(folder,`${String(i).padStart(8,'0')}.png`),Buffer.from(png,'base64'));
    }
    return path.join(folder,'%08d.png');
  } finally { await browser.close(); }
}
