import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileAtomicSync } from '../state-file-quarantine';

export const DAY = 86400000;
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const lanes = ['memory','skills','workflow'] as const;
export type Lane = typeof lanes[number];
export type Mode = 'off'|'observe'|'approved';
export type Outcome = 'failed'|'pending'|'verified'|'unknown';
export type Benefit = 'mixed'|'observed_success'|'repeated_failure'|'inconclusive'|'no_opportunity'|'superseded';
export function outcome(r:{status:string; id?:string; verified?:boolean}):Outcome {
  if (r.status==='failed') return 'failed';
  if (!r.id) return 'unknown';
  if (r.status==='pending') return 'pending';
  return r.status==='executed' && r.verified===true ? 'verified':'unknown';
}
export function follow(results:Outcome[]):Benefit {
  if (!results.length) return 'no_opportunity';
  if (results.includes('verified') && results.includes('failed')) return 'mixed';
  if (results.some(x=>x==='pending'||x==='unknown')) return 'inconclusive';
  return results.includes('verified')?'observed_success':'repeated_failure';
}
export function screen(check:{source:boolean;target:boolean;authority:boolean;behavior:boolean|null}) {
  if (!check.source || !check.target || !check.authority) return 'hard_block';
  return check.behavior===true?'pass':check.behavior===false?'regression':'inconclusive';
}
export interface Receipt {offered:string[]; read:string[]; errors:string[]; outcome:Outcome; recovered?:boolean; partial?:boolean; model?:string; duration?:number; tools?:number}
export interface Admission {session:string; stamp:number; message:string; turn:string; task:string; origin:string}
export interface Episode {id:string; session:string; stamp:number; version:string; task:string; gen:string; at:number; receipt?:Receipt; inspected?:boolean; labels?:Record<string,'relevant'|'irrelevant'>}
export interface Case {
  id:string; lane:Lane; key:string; sources:string[]; gen:string; at:number; kind:string; target?:string;
  phase:'open'|'declined'|'snoozed'|'blocked'|'saved'|'pending'|'undone'|'conflict'|'uncertain'|'resolved';
  until?:number; version?:string; effect?:string; observations?:Array<{event:string; result:Outcome}>;
}
export interface Operation {id:string; caseId:string; before:string; after:string; at:number; action:'apply'|'undo'; state:'prepared'|'committed'|'verified'|'conflict'|'uncertain'; target:string; artifact:string; item?:string; archive?:string; date?:string; family?:string; proof?:string; previous?:string[]}
export interface State {
  schema:1; scope:string; gen:string; mode:Mode; enabled:Lane[]; events:Episode[]; cases:Case[]; operations:Operation[];
  cursor:number; inspected:number; gaps:number; cold:number; rotation:number; deferred:number; lastReview:number; lastPrompt:number; dispatch?:{at:number;gen:string;state:'reserved'|'invalid'|'complete'|'uncertain'};
}
// Small, installation-private index. No prompts, output text, candidate bodies, secrets or authority tokens.
// Writes are synchronous inside one gateway and never span a model call, index refresh, or remote action.
export class Journal {
  readonly file:string; readonly scope:string;
  constructor(root:string, owner:string,readonly clock:()=>number=Date.now) {
    if(!owner) throw Error('Missing owner');
    this.scope=digest([path.resolve(root),owner]);
    this.file=path.join(root,'brain-learning-v1',this.scope+'.json');
  }
  fingerprint(value:unknown){return digest([this.scope,value]);}
  private load():State {
    if(!fs.existsSync(this.file)) return {schema:1,scope:this.scope,gen:'initial',mode:'off',enabled:[],events:[],cases:[],operations:[],cursor:0,inspected:0,gaps:0,cold:0,rotation:0,deferred:0,lastReview:0,lastPrompt:0};
    const stat=fs.lstatSync(this.file);
    if(!stat.isFile()||stat.size>2*1024*1024) throw Error('Invalid learning store');
    const s:State=JSON.parse(fs.readFileSync(this.file,'utf8'));
    if(s.schema!==1 || s.scope!==this.scope || !['off','observe','approved'].includes(s.mode)||!Array.isArray(s.operations)||!Array.isArray(s.events)||!Array.isArray(s.cases)) throw Error('Invalid learning store');
    return s;
  }
  private sweep(s:State){
    const cutoff=this.clock()-30*DAY;
    s.events=s.events.filter(e=>e.at>cutoff);
    const live=new Set(s.events.map(e=>e.id));
    s.cases=s.cases.filter(c=>c.at>cutoff && c.sources.every(id=>live.has(id)));
    for(const c of s.cases) if(c.observations) c.observations=c.observations.filter(o=>live.has(o.event));
    s.operations=s.operations.filter(o=>o.at>cutoff || o.state==='prepared'||o.state==='committed');
  }
  view(){const s=this.load();this.sweep(s);return s;}
  transact<T>(fn:(s:State)=>T):T {
    const dir=path.dirname(this.file);
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    if(fs.lstatSync(dir).isSymbolicLink())throw Error('Unsafe journal path');
    const lock=this.file+'.lock';
    // Never steal a live process's lock. A dead local writer left a complete pre- or post-rename file.
    if(fs.existsSync(lock)) {
      const pid=Number(fs.readFileSync(lock,'utf8'));
      if(Number.isSafeInteger(pid)&&pid>0) try { process.kill(pid,0); } catch(e:any){if(e.code==='ESRCH')fs.unlinkSync(lock);}
    }
    fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
    try {
      const s=this.view(), result=fn(s);
      const data=JSON.stringify(s);
      if(Buffer.byteLength(data)>2*1024*1024) throw Error('Learning capacity exceeded');
      writeFileAtomicSync(this.file,data);
      return result;
    } finally {fs.unlinkSync(lock);}
  }
  configure(mode:Mode,enabled:Lane[],expected?:string){
    if(!['off','observe','approved'].includes(mode)||!Array.isArray(enabled)||enabled.some(l=>!lanes.includes(l)))throw Error('Invalid mode');
    this.transact(s=>{
      if(expected!==undefined&&s.gen!==expected)throw Error('Stale settings');
      s.mode=mode;s.enabled=[...new Set(enabled)];s.gen=randomUUID();
      s.events=s.events.filter(e=>e.receipt);
      s.cases=s.cases.filter(c=>c.phase!=='open' && c.phase!=='blocked' && c.phase!=='snoozed');
      if(mode==='off'){s.events=[];s.cases=[];}
      for(const e of s.events){e.gen=s.gen;e.inspected=false;}
    });
  }
  revoke(session:string){
    if(!fs.existsSync(this.file))return;
    this.transact(s=>{s.events=s.events.filter(e=>e.session!==session);this.sweep(s);});
  }
  admit(input:Admission):string|undefined {
    if(input.origin!=='owner'||!input.task||!input.turn||!input.session||input.session.length>256||!input.message.trim()||input.message.length>32000||this.view().mode==='off')return;
    return this.transact(s=>{
      const task=this.fingerprint([input.session,input.task]);
      if(s.mode==='off'||s.events.some(e=>e.task===task))return;
      if(s.events.length>=384){
        const pinned=new Set(s.cases.flatMap(c=>[...c.sources,...(c.observations||[]).map(o=>o.event)]));
        const evict=s.events.findIndex(e=>e.inspected&&!pinned.has(e.id));
        if(evict<0){s.gaps++;return;}
        s.events.splice(evict,1);s.gaps++;
      }
      const id=this.fingerprint([input.turn,task,s.gen]);
      s.events.push({id,session:input.session,stamp:input.stamp,task,version:this.fingerprint(input.message),at:this.clock(),gen:s.gen});return id;
    });
  }
  finish(id:string,receipt:Receipt){
    this.transact(s=>{
      const row=s.events.find(e=>e.id===id);
      if(!row||row.receipt||row.gen!==s.gen||s.mode==='off')return;
      const ids=(items:string[])=>[...new Set(items.filter(x=>/^[\w.-]{1,80}$/.test(x)))].slice(0,10);
      row.receipt={offered:ids(receipt.offered),read:ids(receipt.read),errors:ids(receipt.errors),outcome:receipt.outcome,
        recovered:!!receipt.recovered,partial:!!receipt.partial||[receipt.offered,receipt.read,receipt.errors].some(x=>new Set(x).size>ids(x).length),
        duration:receipt.duration,tools:receipt.tools,model:receipt.model?this.fingerprint(receipt.model):undefined};
      if(row.receipt.partial)s.gaps++;
    });
  }
}
