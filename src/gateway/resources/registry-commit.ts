import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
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
// Owner evidence written into every claim and editing marker: the owning
// process's own start time. A later process that reuses the PID has a
// different start time, which is positive evidence the marker is stale.
const ownStart=Math.round(performance.timeOrigin);
const ownerEvidence=()=>JSON.stringify({pid:process.pid,start:ownStart});
function recordedStart(file:string,pid:number):number|undefined {
  try {
    const text=fs.readFileSync(file,'utf8');
    if(!text||text.length>256)return undefined;
    const owner=JSON.parse(text);
    return owner?.pid===pid&&Number.isSafeInteger(owner.start)&&owner.start>0?owner.start:undefined;
  } catch {return undefined;}
}
// Identity probes run a synchronous subprocess; remember answers briefly so a
// held claim does not stall every save attempt on the main thread.
const probes=new Map<number,{at:number;start?:number}>();
export function probeProcessStart(pid:number):number|undefined {
  const cached=probes.get(pid);
  if(cached&&Date.now()-cached.at<60_000)return cached.start;
  let start:number|undefined;
  try {
    const options={encoding:'utf8' as const,timeout:1200,windowsHide:true,stdio:['ignore','pipe','ignore'] as ['ignore','pipe','ignore']};
    const value=process.platform==='win32'
      ? Number(execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',`[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],options))
      : Date.parse(execFileSync('/bin/ps',['-p',String(pid),'-o','lstart='],{...options,env:{...process.env,LC_ALL:'C'}}).trim());
    if(Number.isFinite(value)&&value>0)start=value;
  } catch { /* unavailable identity remains uncertain */ }
  probes.set(pid,{at:Date.now(),start});
  return start;
}
export const testHooks={probe:probeProcessStart,clearProbes:()=>probes.clear()};
const uncertainWarned=new Set<string>();
// A stale PID alone is insufficient evidence. Only retire a live PID's marker
// on positive evidence: this module released it, its recorded owner start (or
// for legacy empty markers, its birth) predates the live process that now
// holds the PID. Elapsed time is never takeover evidence, and an identity
// that cannot be checked keeps the marker (an uncertain claim is never stolen).
function releasedClaim(file:string,pid:number) {
  if(released.has(file))return true;
  let birth:number;
  try {birth=fs.statSync(file).birthtimeMs;} catch(e:any){return e.code==='ENOENT';}
  if(!Number.isSafeInteger(pid) || pid<=0)return false;
  const recorded=recordedStart(file,pid);
  // A PID reuser can only start after the recorded owner exited, and a live
  // owner's OS start time never follows its own recorded timeOrigin.
  if(pid===process.pid)return recorded!==undefined ? recorded<ownStart : birth>0&&birth<performance.timeOrigin-2000;
  // Only probe anomalous contenders (claims are short; editing markers are
  // long-lived but must still be retired once their owner is gone).
  const age=Date.now()-(birth>0?birth:recorded??Date.now());
  if(age<30_000)return false;
  const start=testHooks.probe(pid);
  if(start===undefined) {
    const name=path.basename(file);
    if(!uncertainWarned.has(name)){uncertainWarned.add(name);console.warn('[Resources] Registry marker owner identity unavailable; keeping it:',name);}
    return false;
  }
  if(recorded!==undefined)return start>recorded+2000;
  return birth>0&&start>birth+2000;
}
export function editing(root:string) {
  const file=path.join(root,`.registry-editing-${process.pid}-${crypto.randomUUID()}`);
  fs.writeFileSync(file,ownerEvidence(),{flag:'wx',mode:0o600});
  return () => remove(file);
}
export function withCommit(root:string, publish:(otherEditors:boolean, pending:string[])=>void) {
  const own=`.registry-claim-${process.pid}-${crypto.randomUUID()}`;
  const file=path.join(root,own);
  fs.writeFileSync(file,ownerEvidence(),{flag:'wx',mode:0o600});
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
      if(!base){
        // Simultaneous first registrations of an artifact share an identity.
        // Preserve both accepted versions but point at the last published one.
        if(key==='resources' && 'workspaceScope' in local){
          if(disk.workspaceScope!==local.workspaceScope || disk.kind!==local.kind || disk.locator?.artifactId!==local.locator.artifactId)throw Error('Registry identity conflict');
          if(disk.status!=='deleted' && local.currentVersionId && addedVersions.has(local.currentVersionId))disk.currentVersionId=local.currentVersionId;
          if(local.sensitive)disk.sensitive=true;
        } else if(key==='links' && 'threadId' in local){
          if(disk.resourceId!==local.resourceId||disk.threadId!==local.threadId)throw Error('Registry identity conflict');
          if(!disk.detachedAt && local.versionId && addedVersions.has(local.versionId))disk.versionId=local.versionId;
        }
        continue;
      }
      // Intentional reattachment creates a new ID; never let an old delta revive a tombstone.
      if(disk.detachedAt||disk.status==='deleted')continue;
      if(disk.workspaceScope!==base.workspaceScope||disk.threadId!==base.threadId||disk.resourceId!==base.resourceId)throw Error('Registry identity conflict');
      // Order conflicts by the timestamps as published, before this loop
      // overwrites disk.updatedAt; otherwise fields after updatedAt (metadata,
      // title, ...) would compare the local edit with itself and keep the
      // older disk value.
      const diskUpdatedAt=String(disk.updatedAt);
      for(const [field,value] of Object.entries(local)) {
        if(['__proto__','constructor','prototype','id','workspaceScope','threadId','resourceId'].includes(field))continue;
        const old=JSON.stringify(base[field]);
        if(old===JSON.stringify(value))continue;
        if(field==='sensitive' && disk.sensitive)continue;
        if(JSON.stringify(disk[field])!==old && JSON.stringify(disk[field])!==JSON.stringify(value)) {
          conflicts++;
          if((field==='currentVersionId'||field==='versionId') && addedVersions.has(String(value))) {disk[field]=value;continue;}
          if(field!=='deletedAt' && field!=='detachedAt' && !(field==='status' && value==='deleted') && field!=='sensitive') {
            if(key==='links'||diskUpdatedAt>=String((local as ResourceRecord).updatedAt))continue;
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
  const text=JSON.stringify({id:batch.id,at:batch.at,before:batch.before,changes:batch.changes});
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
// Parking never deletes. If the rename itself fails, the batch stays where it
// is (kept for the next attempt or an operator) and the caller continues.
const skipWarned=new Set<string>();
function park(root:string,name:string,reason:'invalid'|'conflict'|'inaccessible'):boolean {
  const file=path.join(root,name);
  const dest=file+'.'+reason;
  try {
    fs.renameSync(file,fs.existsSync(dest)?`${dest}.${crypto.randomUUID()}`:dest);
  } catch(e:any) {
    if(e?.code==='ENOENT')return true;
    if(!skipWarned.has(name)){skipWarned.add(name);console.error('[Resources] Pending registry batch could not be parked; keeping it in place:',reason,name,e?.code||'RENAME_FAILED');}
    return false;
  }
  console.error('[Resources] Pending registry batch parked:',reason,name);
  return true;
}
// Errors that belong to one recovery file, not to the registry as a whole.
const fileFaults=new Set(['EACCES','EPERM','EISDIR','ELOOP','EIO','EINVAL','ENAMETOOLONG']);
const transientFaults=new Set(['EBUSY','EAGAIN','EMFILE','ENFILE']);
/** Isolate one unreadable recovery file. Returns false only for registry-wide faults. */
function isolate(root:string,name:string,e:any):boolean {
  if(e?.code==='ENOENT')return true; // already replayed and removed by another writer
  // Windows reports sharing/AV locks and delete-pending files as EPERM: retry those.
  const transient=transientFaults.has(e?.code)||(process.platform==='win32'&&e?.code==='EPERM');
  if(!transient&&fileFaults.has(e?.code)){park(root,name,'inaccessible');return true;}
  if(transient) {
    if(!skipWarned.has(name)){skipWarned.add(name);console.warn('[Resources] Pending registry batch temporarily unreadable; retrying later:',name,e.code);}
    return true;
  }
  return false;
}

const conflictMessages=['Missing resource','Registry changed externally: missing base row','Registry identity conflict'];
// Only resources and links can be mutated in place during rebase.
// Stage those objects and all array appends; never copy unrelated snapshot data.
// Returns undefined for a batch that conflicts with the published registry.
export function stageBatch(state:ResourceState,batch:Batch):ResourceState|undefined {
  const touched=new Set([...batch.changes.resources,...batch.changes.links].map(r=>r.id));
  const staged={...state,resources:state.resources.map(r=>touched.has(r.id)?{...r}:r),
    links:state.links.map(r=>touched.has(r.id)?{...r}:r),versions:state.versions.slice(),provenance:state.provenance.slice()};
  try {
    const resources=new Set([...state.resources,...batch.changes.resources].map(r=>r.id));
    for(const row of [...batch.changes.links,...batch.changes.versions,...batch.changes.provenance]) {
      if(!resources.has(row.resourceId))throw Error('Missing resource');
    }
    rebase(staged,batch);
    return staged;
  } catch(e) {
    if(!(e instanceof Error) || !conflictMessages.includes(e.message))throw e;
    return undefined;
  }
}
export function parkPending(root:string,name:string,reason:'conflict'|'inaccessible'):boolean {
  return spillPattern.test(name)&&park(root,name,reason);
}
export function stageRecovery(root:string,state:ResourceState,batch:Batch):ResourceState|undefined {
  const staged=stageBatch(state,batch);
  if(!staged)park(root,`.registry-pending-${batch.id}`,'conflict');
  return staged;
}

// Keep only ordering metadata across the backlog. The body budget limits a
// single publication, even when multiple files approach the individual limit.
export function* pendingBatches(root:string,names:string[],sanitize:(batch:Batch)=>void,capacity:number) {
  if(capacity<=0)return;
  const order:{name:string;at:number;size:number}[]=[];
  for(const name of names){
    try {
      const file=path.join(root,name);
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.size>limit)throw Error('Invalid recovery file');
      const fd=fs.openSync(file,'r');
      const buf=Buffer.alloc(96);
      let header:string;
      try {header=buf.toString('utf8',0,fs.readSync(fd,buf,0,buf.length,0));} finally {fs.closeSync(fd);}
      const leading=/^\{"id":"[0-9a-f-]{36}","at":(\d+),/.exec(header);
      order.push({name,at:leading?Number(leading[1]):loadBatch(root,name).at!,size:stat.size});
    } catch(e:any){
      if(!e?.code)park(root,name,'invalid');
      else if(!isolate(root,name,e))throw e;
    }
  }
  let bytes=0;
  for(const item of order.sort((a,b)=>a.at-b.at||a.name.localeCompare(b.name)).slice(0,Math.min(capacity,1024))){
    if((bytes+=item.size)>limit*2)break;
    let batch:Batch;
    try {batch=loadBatch(root,item.name);sanitize(batch);}
    catch(e:any){
      if(!e?.code)park(root,item.name,'invalid');
      else if(!isolate(root,item.name,e))throw e;
      continue;
    }
    yield batch;
  }
}
export function discardBatch(root:string,name:string){if(spillPattern.test(name))remove(path.join(root,name));}
