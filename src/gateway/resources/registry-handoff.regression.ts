import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { createResourceStore } from './resource-store';

async function main() {
  if (process.argv[2] === 'peer') {
    const root = process.argv[3];
    const store = createResourceStore({rootDir:root,workspacePath:root});
    process.on('message', (msg:any) => {
      try {
        if (msg.op === 'add') store.registerArtifact(msg.id, {id:msg.id,title:msg.id});
        if (msg.op === 'version') store.attach({threadId:'same',kind:'web_page',title:'same',origin:'web_fetch',locator:{type:'url',url:'https://example.org/shared'},content:msg.id,snapshotKind:'text'});
        if (msg.op === 'delete') store.deleteResource(msg.id);
        if (msg.op === 'pin') store.setPinned('a',msg.id,true);
        if (msg.op === 'detach') store.detach('a',msg.id);
        if (msg.op === 'flush') store.flushSync();
        process.send!('ok');
      } catch (e:any) { process.send!(e.code || e.message); }
    });
    process.once('disconnect',()=>process.exit());
    process.send!('ready');return;
  }
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'registry-pair-'));
  const file=path.join(root,'registry.json');
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'));
  const peers=[0,1].map(()=>fork(process.argv[1],['peer',root],{execArgv:['--import','tsx']}));
  const send=async (i:number,op:string,id?:string)=>{
    for(let tries=0;tries<100;tries++) {
      const response=once(peers[i],'message');peers[i].send({op,id});const [result]=await response;
      if(result==='EBUSY'){await new Promise(r=>setTimeout(r,10+Math.random()*25));continue;}
      assert.equal(result,'ok');return;
    }
    throw Error('commit contention');
  };
  try {
    await Promise.all(peers.map(p=>once(p,'message')));
    await Promise.all([send(0,'add','a'),send(1,'add','b')]);
    await send(0,'flush');await send(1,'flush');
    assert.equal(read().links.length,2,'lost link');
    const id=read().links.find((l:any)=>l.threadId==='a').resourceId;
    await send(0,'pin',id);await send(1,'detach',id);await send(1,'flush');await send(0,'flush');
    assert.ok(read().links.find((l:any)=>l.threadId==='a').detachedAt);
    await send(0,'add','a');await send(1,'delete',id);await send(1,'flush');await send(0,'flush');
    assert.equal(read().resources.find((r:any)=>r.id===id).status,'deleted');
    const end=Date.now()+Number(process.env.REGISTRY_SOAK_MS || 0);let count=0;
    do {
      await Promise.all([send(0,'add',`left${count}`),send(1,'add',`right${count}`)]);
      await Promise.all([send(0,'flush'),send(1,'flush')]);count++;
      const all=read();assert.equal(new Set(all.resources.map((r:any)=>r.id)).size,2+2*count);
      assert.equal(all.resources.find((r:any)=>r.id===id).status,'deleted');
      if(Date.now()<end)await new Promise(r=>setTimeout(r,450));
    } while(Date.now()<end);
    const store=createResourceStore({rootDir:root,workspacePath:root});
    store.registerArtifact('recovery',{id:'spill',title:'spill'});
    store.savePending();
    const name=fs.readdirSync(root).find(n=>n.startsWith('.registry-pending-'))!;
    const backup=fs.readFileSync(path.join(root,name));
    assert.equal(store.debugState().resources.length,2+2*count,'reads do not replay');
    store.flushSync();
    assert.equal(store.debugState().resources.length,3+2*count);
    assert.equal(fs.existsSync(path.join(root,name)),false);
    fs.writeFileSync(path.join(root,name),backup);
    store.registerArtifact('recovery',{id:'spill2',title:'second'});
    store.flushSync();
    assert.equal(read().resources.length,4+2*count);
    assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.registry-')));
    const fresh=store.attach({threadId:'recover',kind:'web_page',title:'pending',origin:'web_fetch',locator:{type:'url',url:'https://example.com/recover?token=PRIVATE_MARKER'},content:'redacted metadata test',snapshotKind:'text'});
    const rename=fs.renameSync;
    try {
      fs.renameSync=()=>{throw Object.assign(Error('disk full'),{code:'ENOSPC'});};
      assert.throws(()=>store.flushSync(),/disk full/);
      assert.throws(()=>store.savePending(),/disk full/);
    } finally { fs.renameSync=rename; }
    store.savePending();
    const pending=path.join(root,fs.readdirSync(root).find(n=>n.startsWith('.registry-pending-'))!);
    const text=fs.readFileSync(pending,'utf8');assert.ok(!text.includes('PRIVATE_MARKER'));
    const invalid=JSON.parse(text);invalid.changes.versions[0].snapshotPath='../outside.txt';
    fs.writeFileSync(pending,JSON.stringify(invalid));
    for(let i=0;i<3;i++)assert.ok(store.debugState().links.length);
    store.flushSync();assert.ok(fs.existsSync(pending+'.invalid'));
    fs.writeFileSync(pending,text);store.flushSync();
    assert.ok(store.debugState().versions.some(v=>v.id===fresh.version!.id));
    const abandoned=path.join(root,'.registry-claim-2147483646-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    fs.writeFileSync(abandoned,'');
    store.registerArtifact('last',{id:'last',title:'last'});store.flushSync();
    assert.ok(!fs.existsSync(abandoned));
    await send(0,'version','first');await send(0,'flush');
    await Promise.all([send(0,'version','second'),send(1,'version','third')]);
    await send(1,'flush');await send(0,'flush');
    const result=read();const shared=result.links.find((l:any)=>l.threadId==='same').resourceId;
    const versions=result.versions.filter((v:any)=>v.resourceId===shared);
    assert.deepEqual(versions.map((v:any)=>v.sequence),[1,2,3]);
    assert.equal(result.resources.find((r:any)=>r.id===shared).currentVersionId,versions[2].id);
    assert.deepEqual(versions.map((v:any)=>fs.readFileSync(path.join(root,v.snapshotPath),'utf8')),['first','third','second']);
    const legacy='res_legacysecret01';
    const image={...result.resources.find((r:any)=>r.id===shared),id:legacy,title:'initial',metadata:{token:'PRIVATE_MARKER'}};
    const seed=(uuid:string,at:number,title:string,before:any[])=>{
      const row={...image,title,updatedAt:new Date(at).toISOString()};
      const batch={id:uuid,at,before,changes:{schemaVersion:1,resources:[row],links:[],versions:[],provenance:[]}};
      fs.writeFileSync(path.join(root,'.registry-pending-'+uuid),JSON.stringify(batch));return row;
    };
    const initial=seed('ffffffff-ffff-ffff-ffff-ffffffffffff',1,'initial',[]);
    seed('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',2,'second',[initial]);
    store.flushSync();assert.equal(read().resources.find((r:any)=>r.id===legacy).title,'second');
    assert.ok(!fs.readFileSync(file,'utf8').includes('PRIVATE_MARKER'));
    const raced=read();const generation=raced.commitId;
    const original=fs.readFileSync;
    try {
      let fired=false;
      fs.readFileSync=((p:any,...args:any[])=>{
        if(p===file&&!fired){fired=true;const next={...raced,commitId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'};fs.writeFileSync(file,JSON.stringify(next));}
        return (original as any)(p,...args);
      }) as typeof fs.readFileSync;
      fs.writeFileSync(file,JSON.stringify({...raced,commitId:generation}));
      store.registerArtifact('race',{id:'race',title:'race'});store.flushSync();assert.ok(fired);
    } finally {fs.readFileSync=original;}
    const unlink=fs.unlinkSync;
    try {
      fs.unlinkSync=(p)=>{if(String(p).includes('.registry-claim-')&&!String(p).endsWith('.released'))throw Object.assign(Error('busy'),{code:'EBUSY'});unlink(p);};
      store.registerArtifact('release',{id:'release',title:'release'});store.flushSync();
    } finally {fs.unlinkSync=unlink;}
    assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.registry-claim-')));
    await send(1,'add','other');await send(1,'flush');
    await send(0,'add','a');await send(1,'add','concurrent');await send(1,'flush');await send(0,'flush');
    const after=read();
    assert.equal(after.resources.find((r:any)=>r.id===id).status,'deleted');
    assert.ok(after.links.some((l:any)=>l.threadId==='a' && !l.detachedAt && l.resourceId!==id && after.resources.some((r:any)=>r.id===l.resourceId && r.status==='available')));
    const liveClaim=path.join(root,`.registry-claim-${peers[0].pid}-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee`);
    fs.writeFileSync(liveClaim,'');
    store.registerArtifact('owner',{id:'owner'});
    assert.throws(()=>store.flushSync(),/busy/);assert.ok(fs.existsSync(liveClaim));
    fs.unlinkSync(liveClaim);store.flushSync();
    const open=fs.openSync;
    try {
      // Markers are created with an exclusive open, then written by fd.
      fs.openSync=((p:any,...args:any[])=>{
        if(String(p).includes('.registry-editing-'))throw Object.assign(Error('marker denied'),{code:'EPERM'});
        return (open as any)(p,...args);
      }) as typeof fs.openSync;
      assert.throws(()=>store.registerArtifact('denied',{id:'denied'}),/marker denied/);
    } finally {fs.openSync=open;}
    assert.ok(!store.debugState().links.some(l=>l.threadId==='denied'));
    store.registerArtifact('accepted',{id:'accepted'});store.flushSync();
    assert.ok(!read().links.some((l:any)=>l.threadId==='denied'));
    await Promise.all([send(0,'add','overlap'),send(1,'add','overlap')]);
    await send(0,'flush');await send(1,'flush');
    assert.equal(read().resources.filter((r:any)=>r.locator.artifactId==='overlap').length,1);
    assert.equal(read().links.filter((l:any)=>l.threadId==='overlap').length,1);
    const accepted=read().links.find((l:any)=>l.threadId==='accepted');
    store.setPinned('accepted',accepted.resourceId,true);store.savePending();
    const badFile=path.join(root,fs.readdirSync(root).find(n=>/^\.registry-pending-[a-f0-9-]{36}$/.test(n))!);
    const bad=JSON.parse(fs.readFileSync(badFile,'utf8'));
    bad.changes.resources[0].title='must not leak';
    bad.before.find((r:any)=>r.threadId).id=bad.changes.links[0].id='link_'+'0'.repeat(32);
    fs.writeFileSync(badFile,JSON.stringify(bad));
    store.registerArtifact('independent',{id:'independent'});store.savePending();
    store.registerArtifact('dirty',{id:'dirty'});
    for(let i=0;i<3;i++)store.flushSync();
    assert.deepEqual(JSON.parse(fs.readFileSync(badFile+'.conflict','utf8')),bad);
    assert.ok(!read().recovered.includes(bad.id));
    assert.ok(!read().resources.some((r:any)=>r.title==='must not leak'));
    for(const t of ['dirty','independent'])assert.ok(read().links.some((l:any)=>l.threadId===t));
    const prefix='.registry-pending-';
    for(let i=0;i<4097;i++) {
      const uid='00000000-0000-0000-0000-'+String(i).padStart(12,'0');
      fs.writeFileSync(path.join(root,prefix+uid),JSON.stringify({id:uid,at:i,before:[],changes:{schemaVersion:1,resources:[],links:[],versions:[],provenance:[]}}));
    }
    store.registerArtifact('backlog',{id:'backlog'});store.flushSync();
    assert.ok(read().links.some((l:any)=>l.threadId==='backlog'));
    const remaining=()=>fs.readdirSync(root).filter(n=>n.startsWith(prefix)&&n.length===prefix.length+36).length;
    assert.ok(remaining()>0&&remaining()<4097);
    for(let i=0;i<40&&remaining();i++)store.flushSync();
    assert.equal(remaining(),0);assert.ok(read().recovered.length<=4096);

    const {drainAndCompleteHost}=await import('../lifecycle.js');
    const completed:string[][]=[];
    await assert.rejects(drainAndCompleteHost(['carried'],async()=>{throw Error('full disk');},async(ids)=>{completed.push(ids!);}),/full disk/);
    assert.deepEqual(completed,[['carried']]);
    console.log('PASS independent writers, detach/delete dominance, spill replay, disk full, unsafe paths, dead claim, concurrent rounds',count);
  } finally {
    await Promise.all(peers.map(async p=>{if(p.exitCode!==null)return;const done=once(p,'exit');p.disconnect();await done;}));
    fs.rmSync(root,{recursive:true,force:true});
  }
}
void main().catch(e=>{console.error(e);process.exitCode=1});
