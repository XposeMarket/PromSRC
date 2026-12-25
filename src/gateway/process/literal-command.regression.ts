import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import {normalizeWorkspaceWrapperTool as normalize} from '../agents-runtime/wrapper-normalizers';
import {classifyCommandTermination as classify} from './command-outcome';
import {ARGV_SUFFIX,literalCommand,observedWindowsBatch} from './literal-command';
import {expandSearchPaths,expandSearchPathsForShell} from './search-path-expansion';
import {ProcessSupervisor} from './supervisor'; import {ProcessRunStore} from './store';
// rg paths PowerShell would pass on unexpanded. Only path arguments change; patterns, globs and other commands do not.
function checkSearchPaths(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pm-rgpath-'));
  try{
    for(const f of ['src/a.ts','src/b.ts','src/b.md','src/.hidden.ts','src/my file.ts','lib/one/x.ts','lib/two/x.ts','lib/two/y.ts'])fs.mkdirSync(path.dirname(path.join(root,f)),{recursive:true}),fs.writeFileSync(path.join(root,f),'needle\n');
    const changes:[string,string][]=[
      ['rg -n needle src/*.ts',"rg -n needle src/a.ts src/b.ts 'src/my file.ts'"],
      ['rg -n needle lib/{one,two}','rg -n needle lib/one lib/two'],
      ['rg needle lib/{one,two}/x*.ts -g *.ts 2>$null | Select-Object -First 3','rg needle lib/one/x.ts lib/two/x.ts -g *.ts 2>$null | Select-Object -First 3'],
      ['rg needle lib/*/y.ts','rg needle lib/one/y.ts lib/two/y.ts'],
      ["$h = rg -nA 2 'a*|b{1,2}' src/a*.ts; ls src/*.ts","$h = rg -nA 2 'a*|b{1,2}' src/a.ts; ls src/*.ts"],
      ['rg -e a* -e b src/b.*','rg -e a* -e b src/b.md src/b.ts'],
      ['rg --files src/b.*','rg --files src/b.md src/b.ts'],
      ['1..2 | % { rg needle src/b.* }','1..2 | % { rg needle src/b.md src/b.ts }'],
    ];
    for(const [typed,want] of changes)assert.equal(expandSearchPaths(typed,root),want);
    // Patterns, option values, redirect targets, quoted or dynamic text, no match, and quoting the scanner does not model.
    for(const same of ['rg src/*.ts','rg -n needle* src','rg -g src/*.ts needle src','rg needle src > src/*.ts','rg needle "src/*.ts"','rg needle $d/*.ts','rg needle src/*.zip','rg needle src/**/*.ts','rg needle src `\n src/*.ts',"@'\nrg needle src/*.ts\n'@",'echo rg needle src/*.ts','git add src/*.ts','rg needle src # src/*.ts','rg -r $1 needle src','rg needle \\\\host\\share\\*.ts',
      // Another folder, a quoted or computed option, anything outside the folder, literal arguments.
      'cd src; rg needle *.ts','if (1) {Set-Location src}; rg needle src/*.ts','rg needle "-g" *.md src','rg needle $opts src/*.ts','rg needle ../*.ts','rg needle src/{a.ts,../../x}','rg needle {C:/x,src}/*.ts','rg needle /src/*.ts',
      // Too many combinations: give up at once.
      `rg needle ${'{a,b}'.repeat(25)}`,`rg needle src/${'*'.repeat(3000)}x`])assert.equal(expandSearchPaths(same,root),same);
    const argv=(...list:string[])=>normalize('workspace_run',{action:'run',program:'rg',argv:list},root)!.args.command as string;
    if(process.platform==='win32'){
      assert.equal(expandSearchPaths(argv('-n','a*|b{1,2}','src/b.*','lib/{one,two}','-g','*.md'),root),argv('-n','a*|b{1,2}','src/b.md','src/b.ts','lib/one','lib/two','-g','*.md'));
      for(const same of [argv('src/*.ts','src'),argv('-e','x','-g','src/*.ts','src'),argv('--','-g','src'),argv("it's *",'src')])assert.equal(expandSearchPaths(same,root),same);
    }
    fs.writeFileSync(path.join(root,'src/{p,q}.txt'),'');
    assert.equal(expandSearchPaths('rg needle src/{p,q}.txt',root),'rg needle src/{p,q}.txt','a file really named that way wins');
    fs.writeFileSync(path.join(root,'-n.log'),'');fs.writeFileSync(path.join(root,'@x.log'),'');
    assert.equal(expandSearchPaths('rg needle *.log',root),"rg needle ./-n.log '@x.log'",'a file name never becomes an option');
    fs.writeFileSync(path.join(root,'a\u2019b.log'),'');
    assert.equal(expandSearchPaths('rg needle *.log',root),'rg needle *.log','a name PowerShell could read as a quote is not inserted');
    // Anything that may change the folder, or run other code, keeps the command as typed.
    for(const before of ["& 'Set-Location' src",'cd src','. ./x.ps1','"$(cd src)"',"Write-Output \"'$(Set-Location src)'\"",'Invoke-Expression x'])assert.equal(expandSearchPaths(before+'; rg needle src/a*.ts',root),before+'; rg needle src/a*.ts');
    assert.equal(expandSearchPaths("git status; 'next'; rg needle src/a*.ts 2>&1 | Select-Object -First 5",root),"git status; 'next'; rg needle src/a.ts 2>&1 | Select-Object -First 5");
    // Links and blocked folders are never listed or named.
    const outside=fs.mkdtempSync(path.join(os.tmpdir(),'pm-outside-'));
    try{
      fs.writeFileSync(path.join(outside,'secret.ts'),'');fs.mkdirSync(path.join(root,'mixed'));fs.symlinkSync(outside,path.join(root,'mixed/link'),'junction');
      for(const same of ['rg needle mixed/link/*.ts','rg needle mixed/*','rg needle mixed/*/*.ts','rg needle m*/link/secret.ts','rg needle mixed/link/{secret,other}.ts'])assert.equal(expandSearchPaths(same,root),same);
    }finally{fs.rmSync(path.join(root,'mixed'),{recursive:true,force:true});fs.rmSync(outside,{recursive:true,force:true});}
    const blocked=(target:string)=>target===path.join(root,'src')||target.startsWith(path.join(root,'src')+path.sep);
    for(const same of ['rg needle src/a*.ts','rg needle s*','rg needle {src,lib}'])assert.equal(expandSearchPaths(same,root,blocked),same);
    // More files than a program + argv call may carry: keep the call the supervisor accepts.
    fs.mkdirSync(path.join(root,'many'));for(let i=0;i<140;i+=1)fs.writeFileSync(path.join(root,'many',`f${i}.ts`),'');
    const many=literalCommand({program:'rg',argv:['needle','many/*.ts']})+ARGV_SUFFIX;
    assert.equal(expandSearchPaths(many,root),many);
    // Nothing is read from disk while the call is only being normalized, before the permission checks.
    assert.equal(normalize('workspace_run',{action:'run',command:'rg needle src/a*.ts'},root)!.args.command,'rg needle src/a*.ts');
    for(const shell of ['bash','cmd'])assert.equal(expandSearchPathsForShell('rg needle src/a*.ts',root,shell),'rg needle src/a*.ts');
    if(process.platform==='win32')assert.equal(expandSearchPathsForShell('rg needle a*.ts',path.join(root,'src'),undefined),'rg needle a.ts');
    for(const [file,step] of [['workspace','case \'run_command\''],['misc','case \'start_process\'']]){
      const body=fs.readFileSync(path.join(__dirname,'../agents-runtime/handlers',file+'.ts'),'utf8').split(step)[1];
      assert.ok(body.indexOf('maybeBlockShellTokenPolicy(')>0&&body.indexOf('maybeBlockShellTokenPolicy(')<body.indexOf('expandSearchPathsForShell('),step+' expands only after its checks');
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
async function main(){
  checkSearchPaths();
  if(process.platform!=='win32')return;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pm-argv-')); const supervisor=new ProcessSupervisor(new ProcessRunStore(path.join(dir,'runs')));
  const args=(x:any)=>normalize('workspace_run',{action:'run',...x})!;
  const command=(x:any)=>{const r=args(x);assert.ifError(r.error);return r.args.command as string;};
  const run=async(c:string)=>{const r=await supervisor.spawn({command:c,cwd:dir,timeoutMs:15000});const e=await r.wait();const record=supervisor.get(r.record.runId)!; const out=classify({code:e.exitCode,reason:e.reason,timedOut:e.timedOut},record.command); if(e.exitCode===1 && out.ok)assert.equal(record.failureSummary,undefined); return {e,out};};
  try{
    fs.writeFileSync(path.join(dir,'build file.ts'),'literal (. from fixture\n');
    const values=['', 'spaces here','C:\\with space\\','a"b',"don't",'$env:X','a;b','pipe|val','🦊'];
    const echo=await run(command({program:'node',argv:['-e','console.log(JSON.stringify(process.argv.slice(1)))','--',...values]}));assert.equal(echo.e.exitCode,0);assert.deepEqual(JSON.parse(echo.e.stdout),values);
    for(const [fields,code,ok] of [[{text:'(.',glob:'build*.ts'},0,true],[{text:'unmatched',glob:'*.ts'},1,true],[{text:'foo',directory:'missing'},2,false],[{text:'(',regex:true},2,false]] as const){ const r=await run(command({search:fields}));assert.equal(r.e.exitCode,code);assert.equal(r.out.ok,ok); }
    for(const extra of [{elevated:true},{pty:true},{shell:'cmd'},{command:'echo other'}])assert.ok(args({search:{text:'hi'},...extra}).error);
    assert.ok(args({search:{text:'x',directory:'build*.ts'}}).error);
    // Strict-schema models fill every unused optional field with an empty placeholder (seen live from gpt-6-astra, 2026-11-18).
    const ph={text:'',directory:'',glob:'',regex:false};
    assert.match(command({command:'',program:'git',argv:['diff','--stat','a...b'],search:ph}),/^git diff --stat a\.\.\.b/);
    assert.equal(command({command:'git status --short',program:'git',argv:[],search:ph}),'git status --short');
    assert.equal(command({command:'git status --short',argv:[],program:''}),'git status --short');
    assert.match(command({command:'',program:'rg',argv:[],search:{text:'needle',directory:'',glob:'',regex:false}}),/^rg -n -F -e needle -- \./);
    for(const action of ['status','wait','log'])assert.ifError(normalize('workspace_run',{action,runId:'run_x',command:'',program:'git',argv:[],search:ph})!.error);
    assert.ok(normalize('workspace_run',{action:'status',runId:'run_x',program:'git',argv:['status']})!.error);
    // Seen live from gpt-6.1-sol, 2026-11-18: the same command in both forms means one thing, so the literal form runs.
    const both={command:'git rev-parse --short HEAD',program:'git',argv:['rev-parse','--short','HEAD'],search:ph};
    assert.equal(command(both),command({program:'git',argv:['rev-parse','--short','HEAD']}));
    assert.equal(command({...both,command:'  git rev-parse --short HEAD '}),command({program:'git',argv:['rev-parse','--short','HEAD']}));
    // Different commands in the two forms fail closed, and the error says how to fix the call.
    assert.match(String(args({...both,argv:['log','-1','--format=%h %s']}).error),/Send one form only/);
    assert.match(String(args({...both,command:'git rev-parse --short HEAD; echo x'}).error),/Send one form only/);
    // Two real forms in one call still fail closed.
    assert.ok(args({command:'echo hi',program:'git',argv:['status']}).error);
    assert.ok(args({command:'',program:'git',argv:['status'],search:{text:'x'}}).error);
    assert.ok(args({command:'echo hi',search:{text:'x'},program:'',argv:[]}).error);

    const miss=await run("Write-Output earlier; rg absent 'build file.ts'");assert.equal(miss.e.exitCode,0);assert.match(miss.e.stdout,/earlier/);assert.match(miss.e.stdout,/step 2\/2: no matches; exit 1/);
    const masked=await run('cmd /c exit 7; Write-Output after');assert.equal(masked.e.exitCode,7);assert.match(masked.e.stdout,/step 1\/2: failed; exit 7/);assert.match(masked.e.stdout,/step 2\/2: ok; exit 0/);
    assert.equal(observedWindowsBatch('cmd /c exit 7; if ($LASTEXITCODE) { exit 0 }'),null);
    assert.equal(classify({code:1,reason:'manual_cancel'},command({search:{text:'foo'}})).ok,false);
    console.log('PASS: supervisor preserved exact argv, search hit/miss/path/regex, exit 7 and both step statuses; control flow and cancellation preserved.');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
