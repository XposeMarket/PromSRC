import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync('web-ui/src/onboarding/meet-panel.js','utf8').replace('export function','function');
let poll, removed = 0, ok = false, completed = 0;
const buttons = {};
const root = {style:{},remove(){},querySelector(key){return buttons[key] = {addEventListener(_,fn){this.click=fn;}};}};
const context = vm.createContext({AbortSignal, console, document:{body:{appendChild(){}},createElement:()=>root},
  window:{addEventListener(){},removeEventListener(){removed++;}},
  setInterval(fn){poll=fn;},clearInterval(){poll=null;},setTimeout(){},clearTimeout(){},
  fetch:async url=>{if(url.endsWith('complete'))completed++;return {ok,json:async()=>({sessionId:'meet'})};}});
vm.runInContext(source,context);
const first=context.showMeetPanel();
await buttons['[data-skip]'].click();
assert.match(buttons['[data-skip]'].textContent,/Retry/);
assert.equal(buttons['[data-start]'].disabled,false);
ok=true;
await buttons['[data-skip]'].click();
assert.equal(await first,null);
const second=context.showMeetPanel();
const click=buttons['[data-start]'].click();
await new Promise(resolve=>setImmediate(resolve));
context.window.activeChatSessionId='other'; poll();
await assert.rejects(second,/did not finish/); await click;
assert.equal(removed,1); assert.equal(poll,null); assert.equal(completed,2);
console.log('Meet: failed skip, retry, leave without completion and cleanup passed');
