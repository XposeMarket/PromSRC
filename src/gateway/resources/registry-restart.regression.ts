import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

async function run() {
  if(process.argv[2]==='host') {
    const {createResourceStore}=await import('./resource-store');
    const {gracefulRestart}=await import('../lifecycle');
    const root=process.env.PROMETHEUS_APP_ROOT!;
    const store=createResourceStore({rootDir:path.join(root,'records'),workspacePath:root});
    store.registerArtifact('restart',{id:'pending'});
    const rename=fs.renameSync;
    fs.renameSync=(from,to)=>{
      if(String(to).startsWith(path.join(root,'records')+path.sep))throw Object.assign(Error('disk full'),{code:'ENOSPC'});
      rename(from,to);
    };
    await gracefulRestart({reason:'repair',title:'isolated restart',handoffPolicy:'never'} as any);
    return;
  }
  for(const fail of [false,true]) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'registry-restart-'));
    try {
      const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
      const port=(listener.address() as net.AddressInfo).port;
      await new Promise<void>(resolve=>listener.close(()=>resolve()));
      const entry=path.join(root,'dist','gateway','server-v2.js');fs.mkdirSync(path.dirname(entry),{recursive:true});
      fs.writeFileSync(entry,fail?'process.exit(7)':`const fs=require('node:fs');const delay=setTimeout(()=>process.exit(2),10000);
        require('node:http').createServer((req,res)=>{fs.writeFileSync('confirmed',String(process.pid));res.end(JSON.stringify({pid:process.pid}));setTimeout(()=>process.exit(),300)}).listen(${port},'127.0.0.1')`);
      const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('PROMETHEUS_')&&k!=='ELECTRON_RUN_AS_NODE'));
      const host=spawn(process.execPath,['--import','tsx',process.argv[1],'host'],{env:{...env,PROMETHEUS_APP_ROOT:root,PROMETHEUS_DATA_DIR:root,PROMETHEUS_CONFIG_DIR:path.join(root,'.prometheus'),PROMETHEUS_WORKSPACE_DIR:path.join(root,'workspace'),PROMETHEUS_GATEWAY_PORT:String(port),PROMETHEUS_CLOSE_OLD_TERMINAL_ON_RESTART:'0'},timeout:45000});
      let logs='';for(const stream of [host.stdout,host.stderr])stream.on('data',d=>{logs+=d;});
      const [exit]=await once(host,'close');assert.equal(exit,1,logs);
      assert.match(logs,/ENOSPC.*ENOSPC/);
      if(fail)assert.match(logs,/replacement failed/i);
      else assert.ok(Number(fs.readFileSync(path.join(root,'confirmed'),'utf8'))>0,logs);
    } finally {await fs.promises.rm(root,{recursive:true,force:true,maxRetries:16,retryDelay:100});}
  }
  console.log('PASS independent restart: replacement confirmed or failure logged, failed durability exits 1');
}
void run().catch(e=>{console.error(e);process.exitCode=1;});
