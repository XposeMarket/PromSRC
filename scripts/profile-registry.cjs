// Local V8 profile attribution. A sampling interval is wall time, not exclusive CPU.
const fs=require('node:fs');
for(const file of process.argv.slice(2)) {
 const {nodes,samples,timeDeltas}=JSON.parse(fs.readFileSync(file,'utf8'));
 const parent=new Map(), names=new Map();
 for(const n of nodes){names.set(n.id,n.callFrame.functionName);for(const child of n.children||[])parent.set(child,n.id)}
 let best={ms:0},run={ms:0},all={ms:0};
 for(let i=0;i<samples.length;i++){
  const stack=new Set();const visited=new Set();for(let j=samples[i];j && !visited.has(j);j=parent.get(j)){visited.add(j);stack.add(names.get(j));}
  if(stack.has('(idle)')){run={ms:0};continue}
  const dt=timeDeltas[i]/1000;
  for(const row of [run,all]){row.ms+=dt;for(const key of ['migrateLegacyHistory','sanitizePersistedState','loadStateFromDisk','sanitizeResourceState','flushSync','writeFileSync','spawn'])if(stack.has(key))row[key]=(row[key]||0)+dt;}
  if(run.ms>best.ms)best=run;
 }
 console.log(require('path').basename(file),{longestBusyMs:best,nonIdleMs:all});
}
