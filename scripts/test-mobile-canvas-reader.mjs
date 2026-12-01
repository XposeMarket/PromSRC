import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
const wk=process.env.GALLERY_WEBKIT==='1';
const browser=wk?await webkit.launch():await chromium.launch({channel:'chromium'});
const doc=process.env.CANVAS_REPORT?await readFile(process.env.CANVAS_REPORT,'utf8'):`# Verification report\n\nParagraph before the table.\n\n| PR | Verified in the live gateway | Test limits |\n|---|---|---|\n| #1010 side-chat paste | **Live-served Chromium helper** accepted a real browser File in a synthetic clipboard event. | No system clipboard access or messages sent. |\n\nParagraph after the table.`;
const wide='\n\n| Device | Status | Owner | Environment | Long identifier |\n|---|---|---|---|---|\n| Phone | Verified | Mobile | Preview | '+ 'abcdefgh'.repeat(10)+' |';
const img='<svg xmlns="http://www.w3.org/2000/svg" width="560" height="960"><rect width="100%" height="100%" fill="#375063"/><circle cx="280" cy="440" r="95" fill="#e8d19d"/></svg>';
try {
 const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,colorScheme:'dark'});
 const errors=[]; page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async r=>{
   const {pathname:p,origin}=new URL(r.request().url());
   if(origin!=='http://reader.test')return r.abort();
   if(p==='/')return r.fulfill({contentType:'text/html',body:`<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles/theme-tokens.css"><link rel="stylesheet" href="/src/styles/mobile.css"><body class="pm-mobile-active"><script>window.__PROM_ENSURE_MARKDOWN_LIBS=async()=>{for(const src of ['/purify','/vendor/marked/marked.min.js']){if(document.querySelector('script[src="'+src+'"]'))continue;await new Promise((ok,fail)=>{const s=document.createElement('script');s.src=src;s.onload=ok;s.onerror=fail;document.head.append(s)});}}</script><script type="module">import {initMobileCanvasSheet} from '/src/mobile/mobile-shell.js';initMobileCanvasSheet()</script>`});
   if(p==='/api/canvas/file')return r.fulfill({json:{content:doc+wide}});
   if(p==='/portrait.svg')return r.fulfill({contentType:'image/svg+xml',body:img});
   if(p==='/purify')return r.fulfill({contentType:'text/javascript',body:await readFile(new URL('../node_modules/dompurify/dist/purify.min.js',import.meta.url))});
   if(/^\/(src|vendor)\//.test(p)) {try{return r.fulfill({contentType:p.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL('../web-ui'+p,import.meta.url))});}catch{}}
   return r.fulfill({status:404,body:''});
 });
 await page.goto('http://reader.test'); await page.waitForFunction(()=>window.__pmCanvasSheet);
 const open=file=>page.evaluate(f=>window.__pmCanvasSheet.open(f),file);
 await open({kind:'file',name:'REPORT.md',path:'REPORT.md',src:'/report'});
 const frame=page.frameLocator('#pm-canvas-body iframe'), td=frame.locator('td').filter({hasText:'#1010'}).first();
 await td.waitFor(); await td.scrollIntoViewIfNeeded();
 const lines=await td.evaluate(el=>{const iter=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let text;while(text=iter.nextNode()){const i=text.data.indexOf('#1010');if(i<0)continue;const r=document.createRange();r.setStart(text,i);r.setEnd(text,i+5);return r.getClientRects().length;}});
 assert.equal(lines,1,'PR number is unbroken');
 const overflow=()=>frame.locator('body').evaluate(el=>el.ownerDocument.documentElement.scrollWidth-el.ownerDocument.documentElement.clientWidth);
 assert.ok(await overflow()<=1,'report fits the phone');
 if(process.env.CANVAS_SCREENSHOT)await page.screenshot({path:process.env.CANVAS_SCREENSHOT});
 const table=frame.getByRole('region',{name:'Scrollable table'}).last();
 assert.ok(await table.evaluate(el=>{el.scrollLeft=200;return el.scrollLeft>10}),'wide table scrolls locally');
 await page.setViewportSize({width:320,height:680}); assert.equal(await overflow(),0); await page.setViewportSize({width:390,height:844});
 await open({kind:'image',name:'Portrait.svg',src:'/portrait.svg'});
 const photo=page.locator('#pm-canvas-body img'), save=page.locator('#pm-canvas-save');
 await photo.evaluate(el=>el.decode()); await page.waitForFunction(()=>parseFloat(document.querySelector('#pm-canvas-body img')?.style.width)>0);
 await page.locator('#pm-canvas-panel').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)).then(()=>undefined));
 const fit=await photo.boundingBox(), b=await save.boundingBox();
 assert.ok(Math.abs(b.y-fit.y-fit.height-10)<2 && Math.abs(b.x+b.width/2-fit.x-fit.width/2)<1,`centered Save below portrait ${JSON.stringify({fit,b})}`);
 const cx=fit.x+fit.width/2,cy=fit.y+fit.height/2;
 if(!wk){
   const cdp=await page.context().newCDPSession(page);
   const touch=(type,pts)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:pts.map(([x,y],id)=>({x,y,id}))});
   // Finger one lands on the picture; finger two starts in the left margin.
   await touch('touchStart',[[fit.x+8,cy-10],[fit.x-6,cy+10]]);
   await touch('touchMove',[[fit.x+75,cy-60],[fit.x-8,cy+40]]); await touch('touchEnd',[]);
   await cdp.detach();
 }else {await page.touchscreen.tap(cx,cy);await page.touchscreen.tap(cx,cy);}
 const z=await photo.boundingBox();assert.ok(z.width>fit.width*2 && z.height>fit.height*2,'actual photo grows');
 assert.ok(await photo.evaluate((el,pt)=>document.elementFromPoint(pt.x,pt.y)===el,{x:cx,y:fit.y-18}),'photo paints outside old frame');
 assert.equal(await page.evaluate(()=>visualViewport.scale),1);
 await page.locator('[data-cs-tab="0"]').click(); await td.waitFor();
 assert.equal(await page.locator('.pm-canvas-sheet-toolbar #pm-canvas-save').count(),1,'normal file action restored');
 assert.deepEqual(errors,[]);console.log(`PASS ${wk?'WebKit':'Chromium'}: report label on one line, wide table scrolls without page overflow, portrait ${fit.width.toFixed(0)}→${z.width.toFixed(0)}px, centered Save and tab restoration`);
}finally{await browser.close();}
