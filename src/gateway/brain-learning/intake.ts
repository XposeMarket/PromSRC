import path from 'node:path';
import fs from 'node:fs';
import {Journal, type Receipt, type Episode} from './journal';
import type {LearningToolResult} from '../learning/turn-recorder';

// Runtime identity is the timing object passed by the HTTP admission path. An
// internal run, queued replay or channel cannot opt in with text, flags or an ID.
const origins=new WeakMap<object,{scope:string;task:string}>();
const active=new WeakMap<object,{j:Journal;id:string;start:number}>();
export function environment(){
  const config=require('../../config/config').getConfig();
  const root:string=config.getWorkspacePath();
  const owner=require('../routes/account.router').getCurrentUserId()||'local';
  return {root,j:new Journal(config.getConfigDir(),JSON.stringify([owner,path.resolve(root)]))};
}
export function stampOrigin(timing:object,task:string){
  try{const {j}=environment();if(j.view().mode!=='off')origins.set(timing,{scope:j.scope,task});}catch{/* An unreadable store cannot enable intake. */}
}
export function startEpisode(timing:{turnId:string},session:string,message:string,stamp:number){
  const proof=origins.get(timing);if(!proof)return;
  origins.delete(timing);
  try{
    const {j,root}=environment();if(proof.scope!==j.scope||require('../session').getSessionExternalAgent(session))return;
    if(require('../resources/reference-service').getReferenceService(root).metadata.forgottenSessions().has(session))return;
    const id=j.admit({origin:'owner',turn:timing.turnId,task:proof.task||timing.turnId,session,message,stamp});
    if(id)active.set(timing,{j,id,start:stamp});
  }catch{/* Best effort, never interrupt the user turn. */}
}
export function extractReceipt(tools:LearningToolResult[],offered:string[],completed:boolean):Receipt {
  const errors=tools.filter(t=>t.error).map(t=>t.name);
  const read=tools.filter(t=>t.name==='skill_read'&&!t.error).map(t=>String((t.args as any)?.id||''));
  const recovered=tools.some((t,i)=>!t.error&&tools.slice(0,i).some(prev=>prev.name===t.name&&prev.error));
  return {offered,read,errors,tools:tools.length,recovered,partial:!completed,outcome:completed&&tools.at(-1)?.error?'failed':'unknown'};
}
export function endEpisode(timing:object,tools:LearningToolResult[],offered:string[],completed:boolean,workspace:string){
  const entry=active.get(timing);if(!entry)return;active.delete(timing);
  try{
    const {root,j}=environment();if(j.scope!==entry.j.scope||path.resolve(workspace)!==path.resolve(root))return;
    const receipt=extractReceipt(tools,offered,completed);receipt.duration=Date.now()-entry.start;
    entry.j.finish(entry.id,receipt);
  }catch{/* Missing terminal receipt remains unknown. */}
}
export function resolveOriginal(e:Pick<Episode,'stamp'|'version'>,history:unknown[],hash:(s:string)=>string){
  const found=history.filter((m:any)=>m?.role==='user'&&m.timestamp===e.stamp) as any[];
  if(found.length!==1||typeof found[0].content!=='string'||hash(found[0].content)!==e.version)return;
  return String(found[0].content);
}
export function originals(root:string,j:Journal){
  const sessions=require('../session');
  const forgotten:Set<string>=require('../resources/reference-service').getReferenceService(root).metadata.forgottenSessions();
  const cache=new Map<string,unknown[]>();let bytes=0;
  return (e:Episode)=>{
    if(forgotten.has(e.session)||sessions.getSessionExternalAgent(e.session))return;
    let history=cache.get(e.session);
    if(!history){
      const loaded=sessions.getLoadedSession(e.session);
      if(loaded)history=loaded.history;
      else {
        const file=sessions.getSessionPath(e.session);if(!fs.existsSync(file))return;
        const stat=fs.lstatSync(file);bytes+=stat.size;
        if(!stat.isFile()||bytes>4*1024*1024)throw Error('Source window unavailable');
        history=JSON.parse(fs.readFileSync(file,'utf8')).history;
      }
      if(!Array.isArray(history))return;cache.set(e.session,history);
    }
    return resolveOriginal(e,history,value=>j.fingerprint(value));
  };
}
export function revokeSession(session:string){const {j}=environment();j.revoke(session);}
