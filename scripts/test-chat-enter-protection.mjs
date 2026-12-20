import fs from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const file=fs.readFileSync('web-ui/src/features/secure-access/protected-plugin-entry.js','utf8');
const start=file.indexOf('export function installComposerSecretGuard(');
const end=file.indexOf('\n}',start);
assert(start>=0 && end>start);
const listeners={},win={addEventListener:(key,fn)=>listeners[key]=fn,removeEventListener:key=>delete listeners[key]};
let notices=0;
const ctx={window:win,Event,queueMicrotask:fn=>fn(),showNotice:()=>notices++,scrubComposerValue:v=>v==='sensitive fixture'?'':null,containsRecognizableSecret:v=>v==='sensitive fixture'};
vm.runInNewContext(file.slice(start,end+2).replace('export ',''),ctx);
const form={},input={value:'',form,dispatchEvent:()=>assert.equal(input.value,'')};
const guard=ctx.installComposerSecretGuard(input,{form});
function check(type,props,block=true){
 let cancelled=false,stopped=false;input.value='sensitive fixture';
 listeners[type]({type,key:'Enter',target:input,preventDefault(){cancelled=true},stopImmediatePropagation(){stopped=true},...props});
 assert.equal(cancelled,block,type+' cancelled '+JSON.stringify(Object.keys(props)));assert.equal(stopped,block);
 if(block) assert.equal(input.value,'');input.value='';
}
for(const shiftKey of [false,true]) for(const mods of [{},{ctrlKey:true},{metaKey:true},{altKey:true}])check('keydown',{shiftKey,...mods});
check('keydown',{isComposing:true},false);check('keydown',{keyCode:229},false);check('keydown',{target:{}},false);check('submit',{target:form});
await Promise.resolve();assert.equal(notices,9);guard.destroy();assert.equal(Object.keys(listeners).length,0);
console.log('PASS Enter modifier matrix, composition, target isolation, form fallback, teardown');
