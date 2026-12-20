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
// Recovery file size limit. Mutable only so tests can exercise chunking cheaply.
export const recoveryHooks = { limit: 16 * 1024 * 1024 };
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
// Exclusive create and owner-evidence write are separate steps: a write that
// fails after the create (ENOSPC, EIO) must not leave an empty marker behind,
// because an orphaned own-PID claim would read as a live claim and block every
// later commit and repair for the rest of this process's life.
function createMarker(file:string) {
  const fd=fs.openSync(file,'wx',0o600);
  try { fs.writeFileSync(fd,ownerEvidence()); }
  catch(e) { try{fs.closeSync(fd);}catch{} remove(file); throw e; }
  fs.closeSync(fd);
}
export function editing(root:string) {
  const file=path.join(root,`.registry-editing-${process.pid}-${crypto.randomUUID()}`);
  createMarker(file);
  return () => remove(file);
}
/**
 * Run `body` while holding this registry's commit claim. Every step that
 * classifies, parks or repairs a pending recovery file runs under a claim, so
 * a peer can never park a pathname that another writer is rewriting (#1292).
 * Throws EBUSY while another live writer holds a claim.
 */
export function withClaim<T>(root:string, body:(otherEditors:boolean, pending:string[])=>T):T {
  const own=`.registry-claim-${process.pid}-${crypto.randomUUID()}`;
  const file=path.join(root,own);
  createMarker(file);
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
    return body(other,pending.sort());
  } finally {remove(file);}
}
export function withCommit(root:string, publish:(otherEditors:boolean, pending:string[])=>void) {
  withClaim(root,publish);
}
/** Waits (ms) between claim attempts before a drain/exit gives up with EBUSY. Mutable for tests. */
export const claimRetry={delays:[25,50,100,200,400]};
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
          // A stale replay of an earlier copy of this row may have published it
          // first. A delete still wins unless the disk row was revived later.
          const deletedAt=String(local.deletedAt??local.updatedAt);
          if(local.status==='deleted' && disk.status!=='deleted' && deletedAt>=String(disk.updatedAt)){
            disk.status='deleted';disk.deletedAt=deletedAt;disk.updatedAt=deletedAt;
          }
        } else if(key==='links' && 'threadId' in local){
          if(disk.resourceId!==local.resourceId||disk.threadId!==local.threadId)throw Error('Registry identity conflict');
          if(!disk.detachedAt && local.versionId && addedVersions.has(local.versionId))disk.versionId=local.versionId;
          // Detach is a tombstone: carry it forward even without a before
          // image, and never clear one already published (H2).
          const link=local as ThreadResourceLink;
          if(link.detachedAt && !disk.detachedAt){
            disk.detachedAt=link.detachedAt;
            if(link.detachedBy)disk.detachedBy=link.detachedBy;
          }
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

export function emptyBatch(b:Batch) {
  const c=b.changes;
  return !b.before.length&&!c.resources.length&&!c.links.length&&!c.versions.length&&!c.provenance.length;
}
const serialize=(b:Batch)=>JSON.stringify({id:b.id,at:b.at,before:b.before,changes:b.changes});
// Split a batch above the recovery limit into independent, individually
// verified batches. Resources come first so a later chunk's links and
// versions find them; a version keeps its provenance events next to it, and
// every mutable row keeps its before image in the same chunk. Chunks are
// replayed in spill order like any other recovery file.
function chunk(batch:Batch):Batch[] {
  const before=new Map(batch.before.map(row=>[row.id,row]));
  const c=batch.changes;
  type Unit={key:'resources'|'links'|'versions'|'provenance';row:any;before?:Mutable;size:number};
  const units:Unit[]=[];
  const unit=(key:Unit['key'],row:any)=>{
    const old=key==='resources'||key==='links'?before.get(row.id):undefined;
    units.push({key,row,before:old,size:Buffer.byteLength(JSON.stringify(row))+(old?Buffer.byteLength(JSON.stringify(old)):0)+2});
  };
  for(const r of c.resources)unit('resources',r);
  const byVersion=new Map<string,any[]>();
  const loose:any[]=[];
  const versionIds=new Set(c.versions.map(v=>v.id));
  for(const e of c.provenance){
    if(e.versionId&&versionIds.has(e.versionId)){const list=byVersion.get(e.versionId)??[];list.push(e);byVersion.set(e.versionId,list);}
    else loose.push(e);
  }
  for(const v of c.versions){unit('versions',v);for(const e of byVersion.get(v.id)??[])unit('provenance',e);}
  for(const e of loose)unit('provenance',e);
  for(const l of c.links)unit('links',l);
  const capacity=recoveryHooks.limit-4096;
  const parts:Batch[]=[];
  let current:Batch|undefined, size=0;
  for(const u of units){
    if(u.size>capacity)throw Error('Pending registry row exceeds recovery limit');
    if(!current||size+u.size>capacity){
      current={id:crypto.randomUUID(),before:[],changes:{schemaVersion:1,resources:[],links:[],versions:[],provenance:[]}};
      parts.push(current);size=0;
    }
    (current.changes[u.key] as any[]).push(u.row);
    if(u.before)current.before.push(u.before);
    size+=u.size;
  }
  return parts;
}
/**
 * Outcome of writing a batch to recovery. `published` holds the ids of parts
 * renamed into place: each may be replayed by any writer from then on, even
 * when its verification read failed. `error` is set only when at least one
 * part was published and a later step failed (partial publication); when
 * nothing was published, spillParts throws instead.
 */
export interface SpillResult { parts:Batch[]; published:Set<string>; verified:Set<string>; error?:unknown }
/**
 * Write a batch to verified recovery.
 * A batch above the recovery limit is chunked; it never blocks publication.
 * Every file is staged as a temp file before any is published, so a write
 * failure (disk full) publishes nothing; each published chunk is complete
 * and independently replayable. keepAt keeps an earlier spill order stamp.
 */
export function spillParts(root:string,batch:Batch,keepAt=false):SpillResult {
  if(!keepAt||!Number.isSafeInteger(batch.at))batch.at=lastSpill=Math.max(Date.now(),lastSpill+1);
  validateBatch(batch,batch.id);
  let text=serialize(batch);
  const parts=Buffer.byteLength(text)>recoveryHooks.limit?chunk(batch):[batch];
  const staged:{id:string;file:string;tmp:string;text:string}[]=[];
  const published=new Set<string>();
  // Renamed is not verified: a part whose read-back failed or mismatched is
  // peer-visible but must never be the only copy a drain relies on.
  const verified=new Set<string>();
  try {
    for(const part of parts){
      if(part!==batch){
        part.at=lastSpill=Math.max(Date.now(),lastSpill+1);
        validateBatch(part,part.id);
        text=serialize(part);
      }
      if(Buffer.byteLength(text)>recoveryHooks.limit)throw Error('Pending registry batch exceeds recovery limit');
      const file=path.join(root,`.registry-pending-${part.id}`);
      const tmp=`${file}.${crypto.randomUUID()}.tmp`;
      staged.push({id:part.id,file,tmp,text});
      fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600,flush:true});
    }
    for(const {id,file,tmp,text} of staged){
      try {fs.renameSync(tmp,file);}
      catch(error){if(!published.size)throw error;return {parts,published,verified,error};}
      published.add(id);
      let same:boolean;
      try {same=fs.readFileSync(file,'utf8')===text;}
      catch(error){return {parts,published,verified,error};}
      if(!same)return {parts,published,verified,error:Error('Pending registry verification failed')};
      verified.add(id);
    }
  } finally {for(const {tmp} of staged)remove(tmp);}
  if(parts.length>1)console.warn('[Resources] Pending registry batch above the recovery limit saved in chunks:',parts.length);
  return {parts,published,verified};
}
/**
 * Make a renamed own copy hold exactly its bytes again. A copy whose
 * verification failed may be corrupt, unreadable or already gone. Memory is
 * the source of truth: park a mismatched file (bytes kept as evidence) and
 * republish the same id and order stamp. A peer that already replayed this
 * id recorded it in `recovered`, so the republished copy is acknowledged on
 * replay, never applied twice. True once the bytes on disk are verified.
 *
 * The whole read, park and republish runs under the commit claim, the same
 * claim a peer holds while it classifies and parks pending files. A peer that
 * already classified the old bytes therefore finishes (parks them) before the
 * repair starts, or starts after it and sees the repaired bytes. Without
 * `claimed` this takes the claim itself and throws EBUSY under contention;
 * the caller keeps the edits in memory and retries.
 */
export function repairOwnCopy(root:string,batch:Batch,claimed=false):boolean {
  if(!claimed)return withClaim(root,()=>repairOwnCopy(root,batch,true));
  const name=`.registry-pending-${batch.id}`;
  const text=serialize(batch);
  let current:string|undefined;
  try {current=readOwnCopy(root,name);}
  catch(e:any){if(e?.code!=='ENOENT')return false;}
  if(current===text)return true;
  if(current!==undefined&&!park(root,name,'invalid',{text:current}))return false;
  try {return spillParts(root,batch,true).verified.has(batch.id);}
  catch {return false;}
}
/** The exact bytes a pending batch was written as (used to pin a park to them). */
export function serializedBatch(batch:Batch):string {return serialize(batch);}
/** Read an own copy, riding out a brief Windows sharing lock (EBUSY/EPERM/EACCES). */
function readOwnCopy(root:string,name:string):string {
  for(let attempt=0;;attempt++){
    try {return fs.readFileSync(path.join(root,name),'utf8');}
    catch(e:any){
      if(attempt>=3||!['EBUSY','EPERM','EACCES'].includes(String(e?.code)))throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25*(attempt+1));
    }
  }
}
/** True when an own copy is still on disk byte for byte, or the registry acknowledged its id. */
export function ownCopySettled(root:string,batch:Batch,recovered:ReadonlySet<string>):boolean {
  if(recovered.has(batch.id))return true;
  try {return readOwnCopy(root,`.registry-pending-${batch.id}`)===serialize(batch);}
  catch {return false;}
}
/** spillParts that throws on any failure; the error carries the published names. */
export function spill(root:string,batch:Batch,keepAt=false):string[] {
  const result=spillParts(root,batch,keepAt);
  const names=(ids:Iterable<string>)=>[...ids].map(id=>`.registry-pending-${id}`);
  if(result.error!==undefined){
    const error=result.error instanceof Error?result.error:Error(String(result.error));
    throw Object.assign(error,{spilled:names(result.published)});
  }
  return names(result.parts.map(p=>p.id));
}
// The bytes each loaded batch was read from, so a later conflict park can
// confirm it moves exactly those bytes.
const loadedText=new WeakMap<Batch,string>();
export function loadedBatchText(batch:Batch):string|undefined {return loadedText.get(batch);}
/** What a classification saw. A park re-checks it immediately before moving the file. */
export interface Seen { text?:string; stat?:fs.Stats }
const seenOf=(e:any):Seen|undefined=>e&&typeof e==='object'?e.recoverySeen:undefined;
function invalid(message:string,seen:Seen):never {throw Object.assign(Error(message),{recoverySeen:seen});}
export function loadBatch(root:string,name:string):Batch {
  const match=spillPattern.exec(name);
  if(!match)throw Error('Invalid recovery name');
  const file=path.join(root,name);
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>recoveryHooks.limit)invalid('Invalid recovery file',{stat});
  const text=fs.readFileSync(file,'utf8');
  let b:Batch;
  try {b=JSON.parse(text);validateBatch(b,match[1]);}
  catch(e:any){
    // Validation failures carry no code; keep the bytes they were judged on.
    if(e&&typeof e==='object'&&!e.code)Object.assign(e,{recoverySeen:{text,stat}});
    throw e;
  }
  b.at??=stat.mtimeMs;
  loadedText.set(b,text);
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
/** Test seam: runs after the identity re-check, immediately before the move. */
export const parkHooks:{beforeMove?:(file:string,reason:string)=>void}={};
// True when the file still holds what the classification saw; undefined when
// it is gone (someone else consumed or parked it).
function unchanged(file:string,seen:Seen):boolean|undefined {
  let now:fs.Stats;
  try {now=fs.lstatSync(file);} catch(e:any){return e?.code==='ENOENT'?undefined:false;}
  if(seen.text!==undefined){
    if(!now.isFile())return false;
    try {return fs.readFileSync(file,'utf8')===seen.text;} catch(e:any){return e?.code==='ENOENT'?undefined:false;}
  }
  if(seen.stat)return now.ino===seen.stat.ino&&now.size===seen.stat.size&&now.mtimeMs===seen.stat.mtimeMs&&now.isFile()===seen.stat.isFile();
  return true;
}
// Move without ever replacing existing evidence. A hard link fails with
// EEXIST instead of overwriting; when the plain name is taken (or the volume
// has no hard links) a fresh unique name is used, which cannot collide.
function moveNoClobber(file:string,dest:string):void {
  try {fs.linkSync(file,dest);}
  catch(e:any){
    if(e?.code==='ENOENT')throw e;
    fs.renameSync(file,`${dest}.${crypto.randomUUID()}`);
    return;
  }
  try {fs.unlinkSync(file);}
  catch(e:any){
    // Leave the batch pending rather than in two places.
    try {fs.unlinkSync(dest);} catch { /* both names hold the same bytes; nothing lost */ }
    throw e;
  }
}
function park(root:string,name:string,reason:'invalid'|'conflict'|'inaccessible',seen?:Seen):boolean {
  const file=path.join(root,name);
  // Park only the bytes that were classified. A file rewritten since then
  // (a repaired own copy) is not this verdict's evidence: leave it pending.
  if(seen){
    const same=unchanged(file,seen);
    if(same===undefined)return true;
    if(!same){
      console.warn('[Resources] Pending registry batch changed after it was classified; not parked:',reason,name);
      return false;
    }
  }
  parkHooks.beforeMove?.(file,reason);
  try {
    moveNoClobber(file,file+'.'+reason);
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
// Windows EPERM is usually a sharing/AV lock, but it is also how Windows
// reports access denied. Retry it with backoff; after parkAfter attempts
// park it (bytes kept) so it cannot suppress pruning and replay forever.
const parkAfter=5;
const lockedRetries=new Map<string,{count:number;next:number}>();
export const retryHooks={parkAfter,clear:()=>lockedRetries.clear()};
function backingOff(file:string){const r=lockedRetries.get(file);return !!r&&Date.now()<r.next;}
/**
 * Isolate one unreadable recovery file. Returns 'gone' when it is no longer
 * pending (removed or parked), 'skipped' when it stays pending for a later
 * pass, and false only for registry-wide faults.
 */
function isolate(root:string,name:string,e:any):'gone'|'skipped'|false {
  if(e?.code==='ENOENT')return 'gone'; // already replayed and removed by another writer
  const windowsLock=process.platform==='win32'&&e?.code==='EPERM';
  const transient=transientFaults.has(e?.code)||windowsLock;
  if(!transient&&fileFaults.has(e?.code))return park(root,name,'inaccessible')?'gone':'skipped';
  if(transient) {
    if(windowsLock){
      const file=path.join(root,name);
      const r=lockedRetries.get(file)??{count:0,next:0};
      r.count++;r.next=Date.now()+Math.min(60_000,500*2**r.count);
      lockedRetries.set(file,r);
      if(r.count>=retryHooks.parkAfter){
        console.warn('[Resources] Pending registry batch still locked after retries; parking it:',name,r.count);
        if(park(root,name,'inaccessible')){lockedRetries.delete(file);return 'gone';}
        return 'skipped';
      }
    }
    if(!skipWarned.has(name)){skipWarned.add(name);console.warn('[Resources] Pending registry batch temporarily unreadable; retrying later:',name,e.code);}
    return 'skipped';
  }
  return false;
}

const conflictMessages=['Missing resource','Registry changed externally: missing base row','Registry identity conflict'];
// Only resources and links can be mutated in place during rebase.
// Stage those objects and all array appends; never copy unrelated snapshot data.
// Returns 'missing' when the batch needs a row the published registry lacks
// (it may depend on a recovery batch not replayed yet) and 'conflict' for an
// identity conflict.
export function tryStage(state:ResourceState,batch:Batch):ResourceState|'missing'|'conflict' {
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
    return e.message==='Registry identity conflict'?'conflict':'missing';
  }
}
// Returns undefined for a batch that conflicts with the published registry.
export function stageBatch(state:ResourceState,batch:Batch):ResourceState|undefined {
  const staged=tryStage(state,batch);
  return typeof staged==='string'?undefined:staged;
}
/** Park a pending file; `text` pins the park to the exact bytes judged (callers hold the claim). */
export function parkPending(root:string,name:string,reason:'conflict'|'inaccessible',text?:string):boolean {
  return spillPattern.test(name)&&park(root,name,reason,text===undefined?undefined:{text});
}
export function stageRecovery(root:string,state:ResourceState,batch:Batch):ResourceState|undefined {
  const staged=stageBatch(state,batch);
  if(!staged)park(root,`.registry-pending-${batch.id}`,'conflict',{text:loadedText.get(batch)??serialize(batch)});
  return staged;
}

// Keep only ordering metadata across the backlog. The body budget limits a
// single publication, even when multiple files approach the individual limit.
// `own` holds this process's recovery copies by id: they are served from
// memory (never read from their file, which may be locked or never written)
// and ordered with the files by spill stamp. Every pending name this pass
// does not yield (backoff, transient fault, capacity, budget) is added to
// `skipped`, so the caller can defer batches that may depend on it.
export function* pendingBatches(root:string,names:string[],sanitize:(batch:Batch)=>void,capacity:number,own:Map<string,Batch>=new Map(),skipped:Set<string>=new Set()) {
  const order:{name:string;at:number;size:number;batch?:Batch}[]=[];
  for(const [id,batch] of own)order.push({name:`.registry-pending-${id}`,at:batch.at??0,size:0,batch});
  for(const name of names){
    if(own.has(name.slice('.registry-pending-'.length)))continue;
    if(backingOff(path.join(root,name))){skipped.add(name);continue;}
    try {
      const file=path.join(root,name);
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.size>recoveryHooks.limit)invalid('Invalid recovery file',{stat});
      const fd=fs.openSync(file,'r');
      const buf=Buffer.alloc(96);
      let header:string;
      try {header=buf.toString('utf8',0,fs.readSync(fd,buf,0,buf.length,0));} finally {fs.closeSync(fd);}
      const leading=/^\{"id":"[0-9a-f-]{36}","at":(\d+),/.exec(header);
      order.push({name,at:leading?Number(leading[1]):loadBatch(root,name).at!,size:stat.size});
    } catch(e:any){
      // Unpinned (no record of what was judged): leave it for the next pass.
      if(!e?.code){const seen=seenOf(e);if(!seen||!park(root,name,'invalid',seen))skipped.add(name);}
      else {
        const outcome=isolate(root,name,e);
        if(!outcome)throw e;
        if(outcome==='skipped')skipped.add(name);
      }
    }
  }
  let bytes=0;
  const sorted=order.sort((a,b)=>a.at-b.at||a.name.localeCompare(b.name));
  const take=Math.max(0,Math.min(capacity,1024));
  for(let i=0;i<sorted.length;i++){
    const item=sorted[i];
    if(i>=take||(bytes+=item.size)>recoveryHooks.limit*2){
      for(const rest of sorted.slice(i))skipped.add(rest.name);
      return;
    }
    if(item.batch){yield item.batch;continue;}
    let batch:Batch|undefined;
    try {batch=loadBatch(root,item.name);sanitize(batch);lockedRetries.delete(path.join(root,item.name));}
    catch(e:any){
      if(!e?.code){
        // A sanitizer rejection is judged on the bytes loadBatch read.
        const text=batch&&loadedText.get(batch);
        const seen=seenOf(e)??(text!==undefined?{text}:undefined);
        if(!seen||!park(root,item.name,'invalid',seen))skipped.add(item.name);
      }
      else {
        const outcome=isolate(root,item.name,e);
        if(!outcome)throw e;
        if(outcome==='skipped')skipped.add(item.name);
      }
      continue;
    }
    yield batch!;
  }
}
export function discardBatch(root:string,name:string){if(spillPattern.test(name))remove(path.join(root,name));}
