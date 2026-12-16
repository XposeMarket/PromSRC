import assert from 'node:assert/strict';
import { mixedPasteChoice } from '../web-ui/src/features/chat/mixed-paste.js';
const file={},before={},original=[before,file];
const input={value:'draft',selectionStart:1,selectionEnd:2,isConnected:true};
const current={session:'a',input,files:original};
const make=()=>mixedPasteChoice('one\ntwo',input,()=>current);
const choose=make();assert.equal(choose([file]),true);assert.deepEqual(original,[before]);assert.equal(input.value,'done\ntwoaft');assert(!choose([file]));
for(const change of [()=>current.session='b',()=>input.value+='x',()=>input.isConnected=false,()=>current.files=[]]){
  current.session='a';current.files=[before,file];input.isConnected=true;const go=make();change();assert(!go([file]));
}
assert.equal(mixedPasteChoice('  ',input,()=>current),null);
assert.equal(mixedPasteChoice('sk-'+'proj-'+'A'.repeat(24),input,()=>current),null);
console.log('PASS private/blank exclusion, bounded choice, selection, prior attachments and stale targets');
