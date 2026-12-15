import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const {nextZoom,scaleBounds}=createRequire(import.meta.url)('../electron/shell-zoom.js');
assert.equal(nextZoom(100,'in'),110);assert.equal(nextZoom(100,'out'),90);
assert.equal(nextZoom(125,'reset'),100);assert.equal(nextZoom(200,'in'),200);assert.equal(nextZoom(75,'out'),75);
assert.equal(nextZoom(4000,'read'),100);assert.equal(nextZoom('125','read'),100);
assert.throws(()=>nextZoom(100,'anything'));
assert.deepEqual(scaleBounds({x:160,y:80,width:640,height:400},1.25),{x:200,y:100,width:800,height:500});
for(const name of ['index','mobile']){const html=fs.readFileSync('web-ui/'+name+'.html','utf8');const viewport=html.match(/<meta name="viewport"[^>]+>/)[0];assert.doesNotMatch(viewport,/user-scalable=no|maximum-scale/);assert.match(viewport,/viewport-fit=cover/)}
console.log('PASS zoom limits, reset, invalid values, scaled bounds and viewport');
const shell=fs.readFileSync('web-ui/src/styles/mobile-shell.css','utf8');
assert.match(shell.slice(shell.indexOf('/* ---------- app shell'),shell.indexOf('.pm-app {',shell.indexOf('/* ---------- app shell'))),/#mobile-root[^}]*touch-action:\s*pan-y pinch-zoom/);
