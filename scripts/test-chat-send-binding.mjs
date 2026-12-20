import assert from 'node:assert/strict';
import {composerKeyAction,sendsChat} from '../web-ui/src/features/chat/composer-keys.js';
import {busySendOptionsForKey,busyComposerHint} from '../web-ui/src/features/chat/runtime/busy-composer-mode.js';
import {createChatPreferences} from '../web-ui/src/settings/chat-device.js';
const dataset={};globalThis.document={documentElement:{dataset}};
for(const mod of ['ctrlKey','metaKey'])for(const mode of ['enter','modifier']){
  dataset.chatSend=mode;
  const e={key:'Enter'},cmd={...e,[mod]:true},alt={...cmd,shiftKey:true};
  assert.equal(sendsChat(e),mode==='enter');assert(sendsChat(cmd));assert.equal(sendsChat(alt,true),mode==='modifier');assert.equal(sendsChat(alt),false);
  assert.equal(composerKeyAction(cmd,{phone:true}),'newline');assert.equal(composerKeyAction(cmd,{menu:true}),'select');
  for(const key of [e,cmd,alt])for(const flag of [{isComposing:true},{repeat:true},{keyCode:229},{altKey:true}])assert(!sendsChat({...key,...flag}));
  assert.deepEqual(busySendOptionsForKey(cmd,'queue'),mode==='enter'?{busyAction:'steer'}:{});
  assert.deepEqual(busySendOptionsForKey(alt,'steer'),mode==='modifier'?{busyAction:'queue'}:{});
  assert.equal(busyComposerHint('queue').placeholder.includes('Shift+Enter'),mode==='modifier');
}
let raw=null;const store=createChatPreferences({getItem:()=>raw,setItem:(k,v)=>{raw=v},removeItem:()=>{raw=null}});
assert.equal(store.save({send:'modifier'},null).values.send,'modifier');assert.throws(()=>store.save({send:'unsafe'},raw));store.save({},raw);assert.equal(raw,null);
console.log('PASS both send bindings, IME, modifier matrix, busy inversion, mobile, storage and reset');
const {loadBusyComposerModeFromServer,setCachedBusyComposerMode,getCachedBusyComposerMode}=await import('../web-ui/src/features/chat/runtime/busy-composer-mode.js');
let finish;const pending=loadBusyComposerModeFromServer(()=>new Promise(r=>{finish=r}));setCachedBusyComposerMode('steer');finish({session:{busyComposerMode:'queue'}});await pending;assert.equal(getCachedBusyComposerMode(),'steer');
