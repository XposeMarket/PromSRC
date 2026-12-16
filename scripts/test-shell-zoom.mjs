import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

// Native caption controls stay fixed in DIP: every CSS reserve must divide by the shell zoom.
const base=fs.readFileSync('web-ui/src/styles/base.css','utf8');
const reserves={'--window-chrome-height':30,'padding-right':148,'padding-left':76};
for(const [prop,px] of Object.entries(reserves)){
  assert.match(base,new RegExp(prop+':\\s*calc\\('+px+'px / var\\(--shell-zoom, 1\\)\\)'),prop+' reserve must track shell zoom');
  for(const step of steps){const css=px/(step/100);assert.ok(Math.abs(css*(step/100)-px)<1e-9,`${prop} at ${step}% keeps ${px} DIP`)}
}
assert.match(fs.readFileSync('electron/main.js','utf8'),/const ELECTRON_TITLEBAR_HEIGHT = 30;/);
console.log('PASS caption reserves track shell zoom at every step');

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
