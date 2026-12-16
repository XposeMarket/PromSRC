import assert from 'node:assert/strict';
import {composerKeyAction as action} from '../web-ui/src/features/chat/composer-keys.js';
const enter={key:'Enter'};
assert.equal(action(enter),'send');
for(const prop of ['ctrlKey','metaKey']) assert.equal(action({...enter,[prop]:true}),'alternate');
for(const event of [{isComposing:true},{keyCode:229},{repeat:true},{defaultPrevented:true},{key:'Escape'}]) assert.equal(action({...enter,...event}),'none');
for(const event of [{shiftKey:true},{altKey:true},{shiftKey:true,ctrlKey:true}])assert.equal(action({...enter,...event}),'newline');
assert.equal(action(enter,{phone:true}),'newline');assert.equal(action(enter,{menu:true}),'select');assert.equal(action({...enter,isComposing:true},{menu:true}),'none');
console.log('PASS ordinary sends, busy alternate, menus, IME, repeat and phone newline');
import { createPastedAttachments } from '../web-ui/src/features/chat/pasted-attachments.js';
const paste=createPastedAttachments(new Set(['png']),new Set(['mp4']),()=> 'video/mp4');
const image=new File(['image'],'image.png',{type:'image/png'});
const mixed=paste.getClipboardAttachmentFiles({files:[image],items:[{kind:'file',getAsFile:()=>image}]});
assert.equal(mixed.length,1);assert.equal(paste.getClipboardFileKind(mixed[0]),'image');
assert.match(mixed[0].name,/^pasted-screenshot-.*\.png$/);
assert.equal(paste.getClipboardAttachmentFiles({files:[],items:[]}).length,0);

