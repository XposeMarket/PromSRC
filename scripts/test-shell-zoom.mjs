import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
const {nextZoom,scaleBounds,shellZoom}=createRequire(import.meta.url)('../electron/shell-zoom.js');
const steps=[75,80,90,100,110,125,150,175,200];

// Step limits, reset and invalid stored values.
assert.equal(nextZoom(100,'in'),110);assert.equal(nextZoom(100,'out'),90);
assert.equal(nextZoom(125,'reset'),100);assert.equal(nextZoom(200,'in'),200);assert.equal(nextZoom(75,'out'),75);
assert.equal(nextZoom(4000,'read'),100);assert.equal(nextZoom('125','read'),100);
assert.throws(()=>nextZoom(100,'anything'));
assert.deepEqual(scaleBounds({x:160,y:80,width:640,height:400},1.25),{x:200,y:100,width:800,height:500});
for(const name of ['index','mobile']){const html=fs.readFileSync('web-ui/'+name+'.html','utf8');const viewport=html.match(/<meta name="viewport"[^>]+>/)[0];assert.doesNotMatch(viewport,/user-scalable=no|maximum-scale/);assert.match(viewport,/viewport-fit=cover/)}

// Persistence: validate, clamp, survive restart, reset removes the file, write failure is reported.
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shell-zoom-'));
const contents=()=>{let f=1;return {getZoomFactor:()=>f,setZoomFactor:v=>{f=v}}};
const file=path.join(dir,'shell-zoom.json');
let wc=contents();let zoom=shellZoom(dir);
assert.deepEqual(zoom(wc,'read'),{value:100,saved:true});
assert.deepEqual(zoom(wc,'in'),{value:110,saved:true});assert.equal(wc.getZoomFactor(),1.1);
assert.equal(JSON.parse(fs.readFileSync(file,'utf8')),110);
wc=contents();zoom=shellZoom(dir);
assert.equal(zoom(wc,'read').value,110,'restart restores the saved zoom');assert.equal(wc.getZoomFactor(),1.1);
assert.deepEqual(zoom(wc,'reset'),{value:100,saved:true});assert.equal(fs.existsSync(file),false,'reset removes the file');
fs.writeFileSync(file,'{not json');wc=contents();zoom=shellZoom(dir);
assert.equal(zoom(wc,'read').value,100,'corrupt file falls back to 100');
fs.writeFileSync(file,'500');wc=contents();zoom=shellZoom(dir);
assert.equal(zoom(wc,'read').value,100,'out-of-range file falls back to 100');
const missing=path.join(dir,'missing','deeper');
wc=contents();zoom=shellZoom(missing);
assert.deepEqual(zoom(wc,'in'),{value:110,saved:false},'write failure applies for the session and reports it');
fs.rmSync(dir,{recursive:true,force:true});
console.log('PASS zoom limits, reset, invalid values, persistence, scaled bounds and viewport');

// Native caption controls stay fixed in DIP; the title band must also hold its own controls.
// Rendered check (Chromium): the real topbar markup and stylesheets at each zoom step, laid out
// as Electron page zoom does (CSS viewport = window DIP / zoom, deviceScaleFactor = zoom).
assert.match(fs.readFileSync('electron/main.js','utf8'),/const ELECTRON_TITLEBAR_HEIGHT = 30;/);
{
  const {chromium}=await import('playwright');
  const web=path.resolve('web-ui');
  const index=fs.readFileSync(path.join(web,'index.html'),'utf8');
  const header=index.slice(index.indexOf('<header class="topbar">'),index.indexOf('</header>',index.indexOf('<header class="topbar">'))+9);
  assert(header.length>100,'topbar markup found');
  const css=[...index.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map(m=>m[1]).filter(h=>!h.startsWith('http'));
  const server=http.createServer((req,res)=>{try{const file=path.resolve(web,'.'+decodeURIComponent(new URL(req.url,'http://x').pathname));if(!file.startsWith(web+path.sep))return res.writeHead(403).end();res.setHeader('Content-Type',file.endsWith('.css')?'text/css':'application/octet-stream');res.end(fs.readFileSync(file))}catch{res.writeHead(404).end()}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${server.address().port}/`;
  const browser=await chromium.launch({headless:true});
  const failures=[];
  try {
    for(const platform of ['win32','darwin']) for(const step of steps){
      const z=step/100;
      const page=await browser.newPage({viewport:{width:Math.round(1440/z),height:Math.round(900/z)},deviceScaleFactor:z});
      await page.setContent(`<!doctype html><html style="--shell-zoom:${z}"><head><base href="${origin}">${css.map(h=>`<link rel="stylesheet" href="${h}">`).join('')}</head><body class="electron-shell electron-${platform}">${header}</body></html>`,{waitUntil:'load'});
      const m=await page.evaluate(()=>{
        const bar=document.querySelector('.topbar').getBoundingClientRect();
        const pad=side=>parseFloat(getComputedStyle(document.querySelector('.topbar-'+side))['padding-'+side]);
        const buttons=[...document.querySelectorAll('.topbar button,.topbar [role="button"],.topbar .status-pill')].filter(e=>e.offsetWidth&&e.offsetHeight&&getComputedStyle(e).visibility!=='hidden').map(e=>{const r=e.getBoundingClientRect();return {id:e.id||e.className,top:r.top,bottom:r.bottom}});
        return {top:bar.top,bottom:bar.bottom,right:pad('right'),left:pad('left'),buttons};
      });
      await page.close();
      const at=`${platform} ${step}%`;
      if(m.bottom*z<30-0.5)failures.push(`${at}: band ${m.bottom*z} DIP below the 30 DIP native caption`);
      if(platform==='win32'&&m.right*z<148-0.5)failures.push(`${at}: right reserve ${m.right*z} DIP < 148`);
      if(platform==='darwin'&&m.left*z<76-0.5)failures.push(`${at}: left reserve ${m.left*z} DIP < 76`);
      if(!m.buttons.length)failures.push(`${at}: no visible topbar controls rendered`);
      for(const b of m.buttons)if(b.top<m.top-0.5||b.bottom>m.bottom+0.5)failures.push(`${at}: ${b.id} ${b.top.toFixed(1)}..${b.bottom.toFixed(1)} outside band ${m.top}..${m.bottom.toFixed(1)}`);
    }
  } finally { await browser.close(); server.close(); }
  assert.deepEqual(failures,[],failures.join('\n'));
}
console.log('PASS rendered title band holds every topbar control and keeps native reserves at every step (Windows and macOS)');

// Phone pinch: no touch-action pan rule in any web-ui stylesheet may drop pinch-zoom.
const styleDir='web-ui/src/styles';
const offenders=[];
for(const f of fs.readdirSync(styleDir).filter(n=>n.endsWith('.css'))){
  const css=fs.readFileSync(path.join(styleDir,f),'utf8');
  for(const m of css.matchAll(/touch-action:\s*([^;}]+)/g)){
    const v=m[1].replace(/!important/,'').trim();
    if(/\bpan-/.test(v)&&!/pinch-zoom/.test(v)) offenders.push(`${f}: ${v}`);
  }
}
assert.deepEqual(offenders,[],'pan-only touch-action blocks pinch: '+offenders.join(', '));
const shell=fs.readFileSync('web-ui/src/styles/mobile-shell.css','utf8');
assert.match(shell.slice(shell.indexOf('/* ---------- app shell'),shell.indexOf('.pm-app {',shell.indexOf('/* ---------- app shell'))),/#mobile-root[^}]*touch-action:\s*pan-y pinch-zoom/);
assert.match(fs.readFileSync('web-ui/src/styles/mobile.css','utf8'),/pm-sa-chat-scrollport \{[^}]*touch-action: pan-y pinch-zoom !important/,'agent chat keeps pinch');
console.log('PASS every pan touch-action keeps pinch-zoom (root, drawer, agent chat, tables)');

// Renderer: keys, exclusions, bounds and the CSS zoom variable, with a fake trusted bridge.
const src=fs.readFileSync('web-ui/src/features/shell/shell-zoom.js','utf8');
const {installShellZoom}=await import('data:text/javascript,'+encodeURIComponent(src));
function harness(platform){
  const calls=[];let value=100;const listeners={};const props={};
  const el=()=>({hidden:true,textContent:'',disabled:false,dataset:{},addEventListener(){} });
  const buttons={in:el(),out:el()};const row=Object.assign(el(),{querySelector:s=>buttons[s.match(/=(\w+)/)[1]],addEventListener(t,fn){listeners.click=fn}});
  const nodes={'shell-zoom-row':row,'shell-zoom-value':el(),'shell-zoom-status':el()};
  const doc={readyState:'complete',documentElement:{style:{setProperty:(k,v)=>{props[k]=v}}},getElementById:id=>nodes[id]};
  const win={document:doc,addEventListener:(t,fn)=>{listeners[t]=fn},prometheusApp:{isElectron:true,platform,shellZoom:async a=>{calls.push(a);value=nextZoom(value,a);return {value,saved:true}}}};
  win.top=win;installShellZoom(win);
  const key=(k,o={})=>{const e={key:k,ctrlKey:platform!=='darwin',metaKey:platform==='darwin',altKey:false,repeat:false,isComposing:false,defaultPrevented:false,target:{closest:()=>null},preventDefault(){this.defaultPrevented=true},...o};listeners.keydown(e);return e};
  return {calls,props,buttons,nodes,key};
}
const tick=()=>new Promise(r=>setTimeout(r,0));
let h=harness('win32');await tick();
assert.deepEqual(h.calls,['read']);assert.equal(h.props['--shell-zoom'],'1');
assert.equal(h.key('=').defaultPrevented,true);await tick();assert.equal(h.props['--shell-zoom'],'1.1');assert.equal(h.nodes['shell-zoom-value'].textContent,'110%');
h.key('-');h.key('0');await tick();assert.deepEqual(h.calls,['read','in','out','reset']);
assert.equal(h.key('=',{repeat:true}).defaultPrevented,false,'held key repeat is ignored');
assert.equal(h.key('=',{altKey:true}).defaultPrevented,false);
assert.equal(h.key('=',{metaKey:true}).defaultPrevented,false,'Win+Ctrl is not app zoom');
assert.equal(h.key('=',{target:{closest:s=>s.includes('.xterm')?{}:null}}).defaultPrevented,false,'terminal/editor keep their bindings');
assert.equal(h.key('=',{isComposing:true}).defaultPrevented,false);
assert.equal(h.key('a').defaultPrevented,false);
for(let i=0;i<12;i++)h.key('=');await tick();assert.equal(h.nodes['shell-zoom-value'].textContent,'200%');assert.equal(h.buttons.in.disabled,true);assert.equal(h.buttons.out.disabled,false);
h=harness('darwin');await tick();
assert.equal(h.key('=',{ctrlKey:true,metaKey:false}).defaultPrevented,false,'macOS uses Cmd, not Ctrl');
assert.equal(h.key('=').defaultPrevented,true);
console.log('PASS renderer keys, exclusions, bounds and --shell-zoom variable');
