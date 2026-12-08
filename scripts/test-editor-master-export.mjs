// node --import tsx scripts/test-editor-master-export.mjs — exercise actual encoders, browser paint, and decoded PCM/pixels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const {renderComposition} = require('../src/gateway/creative/renderers/composition_renderer.ts');
const {resolveRuntimeBinary} = require('../src/runtime/dependencies.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'editor-master-'));
const ff = args => execFileSync(resolveRuntimeBinary('ffmpeg',{allowPathFallback:true}),['-v','error',...args],{cwd:dir});
const clip=(id,trackId,inMs,outMs,file)=>({id,trackId,inMs,outMs,trimStartMs:0,lane:'source-video',source:{kind:'source-video',path:file},meta:{}});
try {
  ff(['-f','lavfi','-i','color=red:s=160x120:r=24:d=3','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-c:a','aac','red.mp4']);
  ff(['-f','lavfi','-i','color=blue:s=160x120:r=24:d=1','-c:v','libx264','blue.mp4']);
  ff(['-f','lavfi','-i','sine=frequency=880:duration=1','voice.wav']);
  ff(['-f','lavfi','-i','color=lime:s=32x32','-frames:v','1','badge.png']);
  const comp={id:'qa',width:160,height:120,frameRate:24,durationMs:4000,background:'#ffffff',tracks:[{id:'base',index:0,kind:'video'},{id:'upper',index:1,kind:'video'}],clips:[clip('a','base',500,3500,'red.mp4'),clip('b','upper',1500,2500,'blue.mp4')],audioTracks:[],meta:{editorAudio:[{path:'voice.wav',startMs:1000,durationMs:400,volume:1}],editorScene:{width:320,height:240,elements:[{id:'badge',type:'image',x:20,y:20,width:64,height:64,opacity:1,meta:{source:'badge.png',startMs:1000,endMs:1500}}],captions:[{text:'CAPTION',startMs:1500,endMs:2250}]}}};
  ff(['-f','lavfi','-i','color=black:s=64x64:r=24:d=1','-vf',"drawbox=x=0:y=0:w=64:h=64:color=yellow:t=fill:enable='gte(t,0.4)'",'-c:v','libx264','reveal.mp4']);
  comp.meta.editorScene.elements.push({id:'reveal',type:'video',x:200,y:20,width:64,height:64,opacity:1,meta:{source:'reveal.mp4',startMs:0,endMs:1000}});
  await renderComposition({composition:comp,workspacePath:dir,outputPath:path.join(dir,'out.mp4')});
  const pixel=(t,x=120,y=60)=>Array.from(ff(['-ss',String(t),'-i','out.mp4','-frames:v','1','-vf',`crop=2:2:${x}:${y},scale=1:1`,'-pix_fmt','rgb24','-f','rawvideo','-']));
  const beforeReveal=pixel(.25,112,20), afterReveal=pixel(.75,112,20);
  assert.ok(beforeReveal.every(v=>v<25) && afterReveal[0]>225 && afterReveal[1]>225 && afterReveal[2]<25, JSON.stringify({beforeReveal,afterReveal}));
  const rgb=[pixel(.25),pixel(.75),pixel(1.2,20,20),pixel(2),pixel(3),pixel(3.75)];
  assert.ok(rgb[0].every(c=>c>235) && rgb[5].every(c=>c>235),JSON.stringify(rgb));
  assert.ok(rgb[1][0]>230 && rgb[2][1]>230 && rgb[3][2]>230 && rgb[4][0]>230,JSON.stringify(rgb));
  // Same blue clip before and after caption-out; its black backplate must disappear.
  const captionOn = pixel(2,72,101), captionOff = pixel(2.375,72,101);
  assert.ok(Math.max(...captionOn.map((c,i)=>Math.abs(c-captionOff[i]))) > 70 && captionOff[2] > 225,JSON.stringify({captionOn,captionOff}));
  const amp=(t,hz)=>{const pcm=ff(['-ss',String(t),'-i','out.mp4','-t','0.15','-vn','-ar','8000','-ac','1','-f','s16le','-']);let re=0,im=0;for(let i=0;i<pcm.length/2;i++){const phase=2*Math.PI*hz*i/8000,v=pcm.readInt16LE(i*2);re+=v*Math.cos(phase);im+=v*Math.sin(phase);}return Math.round(Math.hypot(re,im)/(pcm.length/2));};
  const levels=[amp(.1,440),amp(.75,440),amp(1.1,440),amp(1.1,880),amp(2,440),amp(3,440)];
  assert.ok(levels[0]<20 && levels[1]>500 && levels[2]>500 && levels[3]>500 && levels[4]<20 && levels[5]>500,JSON.stringify(levels));
  console.log('master MP4: gap → base → still → upper → resumed base → gap',rgb,'PCM 440/880 Hz',levels);
} finally {fs.rmSync(dir,{recursive:true,force:true});}
