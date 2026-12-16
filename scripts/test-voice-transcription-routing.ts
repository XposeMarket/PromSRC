import assert from 'node:assert/strict';
import { transcribeWithChoice } from '../src/gateway/voice/transcription-choice';
import { canWriteTranscriptionChoice } from '../src/gateway/voice/transcription-choice';
import { readFileSync } from 'node:fs';
async function main(){
 // The account middleware runs first. No device without owner proof may grant or change providers.
 assert.equal(canWriteTranscriptionChoice(false,'auto','unset'),true);
 assert.equal(canWriteTranscriptionChoice(false,undefined,'auto'),false);
 assert.equal(canWriteTranscriptionChoice(false,'auto','xai'),false);
 assert.equal(canWriteTranscriptionChoice(false,'openai','unset'),false);
 assert.equal(canWriteTranscriptionChoice(true,undefined,'auto'),true);
 assert.match(readFileSync('web-ui/src/voice/voice-provider-settings.js','utf8'),/data-transcription-save[^>]*min-height:44px/);
 const calls:string[]=[]; let choice:unknown;
 const send=(provider:string,requested?:unknown)=>transcribeWithChoice(provider,requested,()=>choice,async p=>{calls.push(p);if(p==='openai')throw Error('offline');return {provider:p,text:'fixture'};});
 for(const invalid of [undefined,null,{},'auto','openai',false]){choice=invalid;calls.length=0;await assert.rejects(send('auto'));assert.equal(calls.length,0);}
 choice={version:1,mode:'auto',revision:'first'};calls.length=0;await assert.rejects(send('auto'));assert.deepEqual(calls,[]);
 await assert.rejects(send('openai'));assert.deepEqual(calls,['openai']);calls.length=0;
 assert.equal((await send('xai')).provider,'xai');assert.deepEqual(calls,['xai']);calls.length=0;
 assert.equal((await send('auto','first')).provider,'xai');assert.deepEqual(calls,['openai','xai']);calls.length=0;
 await assert.rejects(transcribeWithChoice('auto','first',()=>choice,async p=>{calls.push(p);choice={version:1,mode:'openai',revision:'next'};throw Error('offline')}));assert.deepEqual(calls,['openai']);
 calls.length=0;await assert.rejects(send('auto','first'));await assert.rejects(send('other'));assert.deepEqual(calls,[]);
 console.log('PASS unconfigured, legacy Auto, corrupt, pinned, explicit retry, revoked in flight and stale revision');
}
main().catch(e=>{console.error(e);process.exitCode=1});
