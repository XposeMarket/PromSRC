import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync('web-ui/src/onboarding/meet-panel.js','utf8');
let poll, removed = 0, ok = false, completed = 0;
const buttons = {};
const root = {style:{},remove(){},querySelector(key){return buttons[key] = {addEventListener(_,fn){this.click=fn;}};}};
const context = vm.createContext({AbortSignal, console, document:{body:{appendChild(){}},createElement:()=>root},
  window:{addEventListener(){},removeEventListener(){removed++;}},
  setInterval(fn){poll=fn;},clearInterval(){poll=null;},setTimeout(){},clearTimeout(){},
  fetch:async url=>{if(url.endsWith('complete'))completed++;return {ok,json:async()=>({sessionId:'meet'})};}});
const draft = new Map();
context.sessionStorage = {setItem:(k,v)=>draft.set(k,v), getItem:k=>draft.get(k), removeItem:k=>draft.delete(k)};
vm.runInContext(source.replaceAll('export function','function'),context);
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

for (const status of [{userId:'A'}, {}]) {
  const {userId} = status;
  const requests = [];
  let completeOk = false;
  context.fetch = async (url, init) => {
    requests.push([url, init.method, init.body]);
    return {ok: !url.endsWith('complete') || completeOk, json:async()=>({sessionId:'meet'})};
  };
  const interview = context.showMeetPanel({userId});
  interview.catch(()=>{}); // A failed completion POST must not reject the interview.
  const started = buttons['[data-start]'].click();
  await new Promise(resolve=>setImmediate(resolve));
  context.window.chatSessions[0].history.push({role:'assistant',content:'[ONBOARDING_COMPLETE]{"name":"Ada"}[/ONBOARDING_COMPLETE]'});
  poll(); await started;
  const expected = {userId:userId ?? 'local', profile:{name:'Ada'}};
  assert.deepEqual(JSON.parse(draft.get('prom.onboarding.meet.profile') ?? 'null'), expected, 'persist interview after failed save');
  assert.equal(context.window.__promOnboardingProfile?.profile.name,'Ada');
  assert.equal(context.readMeetDraft('B'),null,'do not offer another user the in-memory draft');
  assert.match(buttons['[data-start]'].textContent,/Retry save/i);
  assert.equal(buttons['[data-skip]'].disabled,true);
  delete context.window.__promOnboardingProfile; // Reload: only session storage survives.
  assert.equal(context.readMeetDraft('B'),null,'do not restore another user’s stored draft');
  assert.equal(context.readMeetDraft(userId)?.name,'Ada');
  completeOk = true;
  await buttons['[data-start]'].click();
  assert.equal((await interview).name,'Ada');
  const resumed=context.showMeetPanel({userId});
  await buttons['[data-start]'].click();
  assert.equal((await resumed).name,'Ada');
  assert.deepEqual(requests, ['start','complete','complete','complete'].map(step=>[`/api/onboarding/meet/${step}`, 'POST', undefined]));
  context.clearMeetDraft(); assert.equal(draft.size,0);
}
console.log('Meet: failed completion preserves named and local profiles; retry and reload do not restart interview');
