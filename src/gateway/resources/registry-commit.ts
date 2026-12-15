import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ResourceState, ResourceRecord, ThreadResourceLink } from './resource-store';


// Commit IDs are first so even a coarse or recycled file identity cannot
// make a cooperating writer mistake a new revision for its own base.
export function readCommit(file:string): string | undefined {
  const fd=fs.openSync(file,'r');
  try {
    const buf=Buffer.alloc(64);
    const count=fs.readSync(fd,buf,0,buf.length,0);
    return /^\{"commitId":"([0-9a-f-]{36})"/.exec(buf.toString('utf8',0,count))?.[1];
  } finally { fs.closeSync(fd); }
}

// Publish a unique claim before inspecting the other claims. Simultaneous
// contenders may both yield, but cannot both enter on a coherent local FS.
// Never unlink a reusable owner name or infer death from elapsed time.
const claimPattern = /^\.registry-(claim|editing)-(\d+)-[0-9a-f-]{36}$/;
const spillPattern = /^\.registry-pending-([0-9a-f-]{36})$/;
const limit = 16 * 1024 * 1024;
const released = new Set<string>();
function remove(file:string) {
  try { fs.unlinkSync(file); }
  catch (e:any) {
    if(e.code!=='ENOENT') {
      if(claimPattern.test(path.basename(file))) {
        const retired=file+'.released';
        try { fs.renameSync(file,retired); released.delete(file); remove(retired); return; }
        catch { released.add(file); }
      }
      console.warn('[Resources] Registry cleanup deferred');return;
    }
  }
  released.delete(file);
}
// A stale PID alone is insufficient evidence. Only retire a live PID's claim
// if it predates this very process, or this module explicitly released it.
function releasedClaim(file:string,pid:number) {
  if(released.has(file))return true;
  if(pid!==process.pid)return false;
  try {const birth=fs.statSync(file).birthtimeMs;return birth>0 && birth<performance.timeOrigin-2000;}
  catch(e:any){return e.code==='ENOENT';}
}
export function editing(root:string) {
  const file=path.join(root,`.registry-editing-${process.pid}-${crypto.randomUUID()}`);
  fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
  return () => remove(file);
}
export function withCommit(root:string, publish:(otherEditors:boolean, pending:string[])=>void) {
  const own=`.registry-claim-${process.pid}-${crypto.randomUUID()}`;
  const file=path.join(root,own);
  fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
  try {
    const pending:string[]=[];
    let other=false;
    for(const name of fs.readdirSync(root)) {
      if(name===own) continue;
      if(spillPattern.test(name)) { pending.push(name);continue; }
      const match=claimPattern.exec(name);
      if(!match)continue;
      const pid=Number(match[2]);
      const candidate=path.join(root,name);
      if(releasedClaim(candidate,pid)){remove(candidate);continue;}
      try { process.kill(pid,0); } catch(e:any) {
        if(e.code==='ESRCH'){remove(path.join(root,name));continue;}
      }
      if(match[1]==='claim') throw Object.assign(Error('Registry commit busy'),{code:'EBUSY'});
      if(pid!==process.pid) other=true;
    }
    publish(other,pending.sort());
  } finally {remove(file);}
}
export function pendingExists(root:string) {
  try {return fs.readdirSync(root).some(name=>spillPattern.test(name));}
  catch(e:any){if(e.code==='ENOENT')return false;throw e;}
}

type Mutable = ResourceRecord | ThreadResourceLink;
export interface Batch { id:string; at?:number; changes:ResourceState; before:Mutable[] }
let lastSpill=0;
export class Changes {
  private readonly originals=new Map<string,Mutable>();
  private readonly touched=new Map<string,Mutable>();
  private readonly lengths:number[];
  readonly id=crypto.randomUUID();
  constructor(state:ResourceState){this.lengths=[state.resources.length,state.links.length,state.versions.length,state.provenance.length];}
  touch(row:Mutable) {
    if(!this.touched.has(row.id)) {
      this.touched.set(row.id,row);
      this.originals.set(row.id,structuredClone(row));
    }
  }
  batch(state:ResourceState):Batch {
    const [r,l,v,p]=this.lengths;
    const resources=state.resources.slice(r),links=state.links.slice(l);
    const added=new Set([...resources,...links].map(x=>x.id));
    const before:Mutable[]=[];
    for(const [id,row] of this.touched) {
      if(added.has(id))continue;
      before.push(this.originals.get(id)!);
      if('threadId' in row)links.push(row);else resources.push(row);
    }
    return {id:this.id,before,changes:{schemaVersion:1,resources,links,versions:state.versions.slice(v),provenance:state.provenance.slice(p)}};
  }
}

// Merge only fields changed from the pre-mutation image, not a stale copy
// of every record. Append-only rows retain their original unique IDs.
export function rebase(target:ResourceState, batch:Batch) {
  // Assign sequences in publication order, without mutating a retryable local batch.
  const changes=structuredClone(batch.changes);
  const sequences=new Map<string,number>();
  const addedVersions=new Map<string,number>();
  if(changes.versions.length) {
    const existing=new Set<string>();
    for(const v of target.versions) {
      existing.add(v.id);
      sequences.set(v.resourceId,Math.max(sequences.get(v.resourceId)??0,v.sequence));
    }
    for(const v of changes.versions) {
      if(existing.has(v.id))continue;
      v.sequence=Math.max(v.sequence,(sequences.get(v.resourceId)??0)+1);
      sequences.set(v.resourceId,v.sequence);
      addedVersions.set(v.id,v.sequence);
    }
    for(const event of changes.provenance) {
      if(event.versionId && event.metadata && addedVersions.has(event.versionId))event.metadata.sequence=addedVersions.get(event.versionId);
    }
  }
  const before=new Map(batch.before.map(row=>[row.id,row]));
  let conflicts=0;
  for(const key of ['resources','links','versions','provenance'] as const) {
    const rows=target[key] as Array<{id:string}>;
    const byId=new Map(rows.map(row=>[row.id,row]));
    for(const local of changes[key]) {
      const disk=byId.get(local.id) as any;
      const base=before.get(local.id) as any;
      if(!disk) {
        if(base)throw Error('Registry changed externally: missing base row');
        rows.push(local);byId.set(local.id,local);continue;
      }
      if(!base)continue;
      // Intentional reattachment creates a new ID; never let an old delta revive a tombstone.
      if(disk.detachedAt||disk.status==='deleted')continue;
      if(disk.workspaceScope!==base.workspaceScope||disk.threadId!==base.threadId||disk.resourceId!==base.resourceId)throw Error('Registry identity conflict');
      for(const [field,value] of Object.entries(local)) {
        if(['__proto__','constructor','prototype','id','workspaceScope','threadId','resourceId'].includes(field))continue;
        const old=JSON.stringify(base[field]);
        if(old===JSON.stringify(value))continue;
        if(field==='sensitive' && disk.sensitive)continue;
        if(JSON.stringify(disk[field])!==old && JSON.stringify(disk[field])!==JSON.stringify(value)) {
          conflicts++;
          if((field==='currentVersionId'||field==='versionId') && addedVersions.has(String(value))) {disk[field]=value;continue;}
          if(field!=='deletedAt' && field!=='detachedAt' && !(field==='status' && value==='deleted') && field!=='sensitive') {
            if(key==='links'||String(disk.updatedAt)>=String((local as ResourceRecord).updatedAt))continue;
          }
        }
        disk[field]=value;
      }
    }
  }
  if(conflicts)console.warn('[Resources] Concurrent registry fields reconciled:',conflicts);
}

export function spill(root:string,batch:Batch) {
  batch.at=lastSpill=Math.max(Date.now(),lastSpill+1);
  validateBatch(batch,batch.id);
  const text=JSON.stringify(batch);
  if(Buffer.byteLength(text)>limit)throw Error('Pending registry batch exceeds recovery limit');
  const file=path.join(root,`.registry-pending-${batch.id}`);
  const tmp=`${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmp,file);
    if(fs.readFileSync(file,'utf8')!==text)throw Error('Pending registry verification failed');
  } finally {remove(tmp);}
}
export function loadBatch(root:string,name:string):Batch {
  const match=spillPattern.exec(name);
  if(!match)throw Error('Invalid recovery name');
  const file=path.join(root,name);
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>limit)throw Error('Invalid recovery file');
  const b:Batch=JSON.parse(fs.readFileSync(file,'utf8'));
  validateBatch(b,match[1]);
  b.at??=stat.mtimeMs;
  return b;
}
function validateBatch(b:Batch,id:string) {
  if(b.id!==id||!Array.isArray(b.before)||b.changes?.schemaVersion!==1||(b.at!==undefined&&!Number.isSafeInteger(b.at)))throw Error('Invalid batch');
  const resourceId=/^res_[A-Za-z0-9_-]{10,}$/;
  const mutable=new Map<string,Mutable>();
  for(const [key,prefix] of [['resources','res'],['links','link'],['versions','ver'],['provenance','prov']] as const) {
    const rows=b.changes[key];
    const pattern=prefix==='res'?resourceId:new RegExp(`^${prefix}_[a-f0-9]{32}$`);
    const ids=new Set<string>();
    if(!Array.isArray(rows))throw Error('Invalid recovery list');
    for(const row of rows){
      if(!row||typeof row.id!=='string'||!pattern.test(row.id)||ids.has(row.id))throw Error('Invalid recovery row');
      ids.add(row.id);
      if(prefix!=='res'&&!resourceId.test((row as ThreadResourceLink).resourceId))throw Error('Invalid recovery reference');
      if(prefix==='res'||prefix==='link')mutable.set(row.id,row as Mutable);
    }
  }
  for(const r of b.changes.resources)if(typeof r.workspaceScope!=='string'||!path.isAbsolute(r.workspaceScope)||!r.locator||typeof r.locator.type!=='string')throw Error('Invalid recovery resource');
  for(const link of b.changes.links)if(typeof link.threadId!=='string'||!link.threadId||!/^res_[a-zA-Z0-9_-]{10,}$/.test(link.resourceId))throw Error('Invalid recovery link');
  for(const v of b.changes.versions)if(v.snapshotPath && ![path.join('content',`${v.id}.txt`),path.join('content',`${v.id}.bin`)].includes(v.snapshotPath))throw Error('Invalid recovery snapshot');
  for(const old of b.before){
    const row=mutable.get(old.id);
    if(!row)throw Error('Unexpected before image');
    mutable.delete(old.id);
    if('threadId' in row){
      if(!('threadId' in old)||old.threadId!==row.threadId||old.resourceId!==row.resourceId)throw Error('Invalid previous link');
    }else if(!('workspaceScope' in old)||old.workspaceScope!==row.workspaceScope||typeof old.locator?.type!=='string'||'threadId' in old)throw Error('Invalid previous resource');
  }
}
export function pendingBatches(root:string,names:string[],sanitize:(batch:Batch)=>void) {
  const result:Batch[]=[];
  for(const name of names){
    try {const batch=loadBatch(root,name);sanitize(batch);result.push(batch);}
    catch(e:any){
      if(e.code)throw e; // transient I/O is not evidence of corruption
      const file=path.join(root,name);
      const dest=file+'.invalid';
      fs.renameSync(file,fs.existsSync(dest)?`${dest}.${crypto.randomUUID()}`:dest);
      console.error('[Resources] Invalid pending registry batch quarantined:',name);
    }
  }
  return result.sort((a,b)=>a.at!-b.at!||a.id.localeCompare(b.id));
}
export function discardBatch(root:string,name:string){if(spillPattern.test(name))remove(path.join(root,name));}
