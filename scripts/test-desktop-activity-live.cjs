// Run only on an interactive Windows checkout: node --import tsx scripts/test-desktop-activity-live.cjs
delete process.env.PROMETHEUS_DESKTOP_ACTIVITY;
delete process.env.PROMETHEUS_DESKTOP_DISPATCH;
const assert=require('node:assert/strict');const {execFileSync}=require('node:child_process');const {chromium}=require('playwright');
const {sessions}=require('../src/gateway/browser/state.ts');const {browserClick}=require('../src/gateway/browser-tools.ts');const {getWin32DesktopHelperClient}=require('../src/gateway/desktop-platform-win32-helper.ts');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function toggle(name){const script=`$ErrorActionPreference='Stop'; Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $p=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | Where-Object { $_.Name -eq 'prometheus-activity.exe' -or ($_.Name -eq 'powershell.exe' -and $_.CommandLine -match 'desktop-activity[.]ps1') }); if($p.Count -ne 1){throw 'Cannot identify test-owned overlay'}; $c=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty,[int]$p[0].ProcessId); $wins=[Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$c); $w=$wins | Where-Object { $_.Current.Name -eq 'Prometheus computer activity' } | Select-Object -First 1; if(!$w){throw ('No pill: '+($wins | ForEach-Object {$_.Current.Name}))}; $c=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty,'${name} Prometheus input'); $b=$w.FindFirst([Windows.Automation.TreeScope]::Descendants,$c);if(!$b){$b=$w.FindFirst([Windows.Automation.TreeScope]::Descendants,(New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty,'${name}')))};if(!$b){throw ('Missing button: '+(($w.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) | ForEach-Object {$_.Current.Name}) -join ','))};$b.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()`;execFileSync('powershell.exe',['-NoProfile','-Command',script],{timeout:5000,windowsHide:true});}
async function checkMissingHelper() {
  const client = getWin32DesktopHelperClient();
  const {resolveDesktopDispatch} = require('../src/gateway/desktop-background-dispatch.ts');
  Object.defineProperty(client, 'available', {configurable:true, get:()=>false});
  try {
    assert.deepEqual(await resolveDesktopDispatch(),{mode:'background'});
    assert.deepEqual(await resolveDesktopDispatch('background'),{mode:'background'});
    assert.deepEqual(await resolveDesktopDispatch('foreground'),{mode:'foreground'});
  } finally { delete client.available; }
  console.log('PASS missing helper: no fallback to physical input');
  const {beforeComputerInput}=require('../src/gateway/desktop-activity.ts');
  const start = Date.now();
  await beforeComputerInput('Foreground'); // Only display the warning; never inject input.
  assert.ok(Date.now()-start >= 1150);
  toggle('Stop'); await delay(180);
  await assert.rejects(beforeComputerInput('Foreground'), /paused by user/);
  toggle('Resume'); await delay(150);
}
async function checkScrollStop(page,id) {
  const {browserScrollCollect,browserScrollCollectV2}=require('../src/gateway/browser-tools.ts');
  for(const collect of [browserScrollCollect,browserScrollCollectV2]) {
    await page.setContent('<body style="height:20000px"><article><h1>one</h1></article></body>');
    // tsx names nested functions in serialized evaluate callbacks; compiled tsc output does not.
    await page.evaluate(()=>{window.__name=fn=>fn;});
    await page.evaluate(()=>scrollTo(0,0));
    const running=collect(id,{scrolls:5,delay_ms:3500,include_initial:false,include_snapshots:false,container_selector:'article',fields:{name:{selector:'h1',type:'text'}}});
    await page.waitForFunction(()=>scrollY>0,null,{timeout:10000});
    const first=await page.evaluate(()=>scrollY); toggle('Stop');
    const result=await running; assert.match(result,/paused by user/); assert.equal(await page.evaluate(()=>scrollY),first);
    toggle('Resume'); await delay(150); console.log('PASS stopped '+collect.name+' between passes; scrollY='+first);
  }
}
async function checkResumedTyping() {
  const {withForegroundArbitration} = require('../src/gateway/desktop/window-mid.ts');
  const client = getWin32DesktopHelperClient();
  const saved = Object.getOwnPropertyDescriptors(client);
  let reads = 0;
  try {
    Object.defineProperties(client, {
      available: {configurable:true, value:true},
      protocolVersion: {configurable:true, value:async()=>7},
      userInputState: {configurable:true, value:async()=>({idleMs: ++reads === 1 ? 60000 : 0})},
    });
    const result = await withForegroundArbitration(0, undefined, async()=>assert.fail('input after resumed typing'));
    assert.match(result, /FOCUS_FAILED/);
    assert.equal(reads, 2);
    console.log('PASS input withheld after activity during foreground warning');
  } finally {
    for (const key of ['available','protocolVersion','userInputState']) {
      delete client[key];
      if (saved[key]) Object.defineProperty(client, key, saved[key]);
    }
  }
}
async function main(){await checkMissingHelper();await checkResumedTyping();const browser=await chromium.launch({channel:'msedge',headless:true});try{const page=await browser.newPage();await page.setContent('<button id="count" onclick="this.textContent=Number(this.textContent)+1">0</button>');const id='overlay-smoke-'+process.pid;sessions.set(id,{page,browser,context:page.context(),refs:new Map(),consoleLogs:[],profileKind:'isolated'});const check=()=>browserClick(id,{selector:'#count'},{observe:'none'});await check();assert.equal(await page.textContent('#count'),'1');toggle('Stop');await delay(180);await assert.rejects(check(),/paused by user/);await assert.rejects(getWin32DesktopHelperClient().backgroundKey(0,'end'),/paused by user/);assert.equal(await page.textContent('#count'),'1');console.log('PASS Stop blocked next browser and helper input; page stayed at 1');toggle('Resume');await delay(150);await check();assert.equal(await page.textContent('#count'),'2');console.log('PASS Resume: real browser counter 1 -> 2');if(process.env.PROM_OVERLAY_CAPTURE!=='1') await checkScrollStop(page,id);if(process.env.PROM_OVERLAY_CAPTURE==='1'){for(let n=0;n<6;n++){await check();await delay(1500);}}}finally{await browser.close();}}
main().then(()=>process.exit(0),err=>{console.error(err);process.exit(1)});
