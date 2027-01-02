// Render the production compact-row and branch functions under the desktop stylesheet stack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { chromium } from 'playwright';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web-ui');
const source = ts.createSourceFile('ui.js', fs.readFileSync(path.join(web, 'src/legacy-desktop-bootstrap.js'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = ['renderChatSessionCard', 'workingSheenHtml', 'renderImportedSourceMeta', '_sidebarInlineBranchMetadata', '_sidebarBranchMetadataForSession', 'renderSidebarBranchIndicator', 'ensureSidebarBranchMetadata', '_getSidebarBranchPopover', 'showSidebarBranchPopover', 'scheduleSidebarBranchPopoverClose', 'hideSidebarBranchPopover'];
const functions = source.statements.filter(n => (ts.isFunctionDeclaration(n) && names.includes(n.name?.text)) || (ts.isVariableStatement(n) && n.declarationList.declarations.some(d=>d.name.getText(source)==='SKILL_STAR_ICON'))).map(n => n.getText(source)).join('\n');
const styles = [...fs.readFileSync(path.join(web, 'index.html'), 'utf8').matchAll(/<link rel="stylesheet" href="(src\/styles\/[^"?]+)(?:\?[^"\s]*)?"/g)].map(m => `<link rel="stylesheet" href="${pathToFileURL(path.join(web, m[1]))}">`).join('\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-rail-'));
const fixture = path.join(dir, 'rows.html');
const identity = await build({ entryPoints: [path.join(web, 'src/features/computers/identity.js')], bundle: true, write: false, globalName: 'identity' });

fs.writeFileSync(fixture, `<!doctype html><html data-skin="p1"><head>${styles}<style>#jobs-list{flex:0 0 auto}</style></head><body><aside id="sidebar" class="sidebar" style="width:280px"><div id="jobs-list"></div><div id="pinned-chats-list"></div><div id="sidebar-projects-section"><div class="project-chat-children"></div></div></aside><script>
const escHtml=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),_pinnedChats=[],_sidebarBranchMetadata=new Map();let _sidebarBranchMetadataRequest=null,_sidebarBranchPopoverCloseTimer=null;
const getSessionSearchResult=()=>null,renderSessionSearchPreview=()=>'',_isSessionWorking=()=>false,getSessionLastMessageAt=()=>0,_isImportedSession=()=>false,renderImportedSourceLogo=()=>'',renderContactAgentLogo=()=>'',timeAgo=()=>'2m ago',queueSessionHoverPreview=()=>{},scheduleSessionHoverPreviewClose=()=>{},scheduleSessionListRefresh=()=>{},hideSessionHoverPreview=()=>{};
${identity.outputFiles[0].text}
const { computerMark } = identity;
${functions}
const s={id:'a',title:'Fix Desktop Right Panel Width Regression',branch:'fix/right-panel-dock-width'};
document.querySelector('#jobs-list').innerHTML=renderChatSessionCard(s)+renderChatSessionCard({id:'b',title:'Release notes'});
document.querySelector('#pinned-chats-list').innerHTML=renderChatSessionCard({...s,id:'p'});
document.querySelector('.project-chat-children').innerHTML=renderChatSessionCard({...s,id:'n'}, {projectNested:true});
</script>`);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(4000);
  const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  await page.goto(pathToFileURL(fixture).href);
  const read = row => row.evaluate(r => {
    const b = sel => { const el=r.querySelector(sel), box=el.getBoundingClientRect(); return {l:box.left,r:box.right,w:box.width,hit:el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2))}; };
    const title=r.querySelector('.job-item-title'), ink=title.firstElementChild;
    return { title:b('.job-item-title'), ink:b('.sidebar-title-ink'), branch:b('.sidebar-branch-indicator'), time:b('.chat-session-top-time'), options:b('.chat-session-options-trigger'), pin:b('.chat-pin-btn'), mask:getComputedStyle(ink).maskImage, overflow:getComputedStyle(title).textOverflow };
  });
  const short=page.locator('[data-session-id=b]');
  assert.equal(await short.locator('.sidebar-branch-indicator').count(),0);
  assert.ok(await short.evaluate(r=>r.querySelector('.sidebar-title-ink').clientWidth <= r.querySelector('.job-item-title').clientWidth));
  const shots=process.env.SIDEBAR_RAIL_SHOTS;
  if (shots) fs.mkdirSync(shots,{recursive:true});
  for (const id of ['a','p','n']) {
    const row=page.locator(`[data-session-id=${id}]`);
    await page.mouse.move(700,300);
    const idle=await read(row);
    assert.ok(idle.ink.w>idle.title.w && idle.overflow==='clip' && idle.mask.includes('linear-gradient'),JSON.stringify(idle));
    assert.ok(idle.title.r<=idle.branch.l && idle.branch.r<=idle.time.l && idle.time.w>0 && idle.options.w===0,JSON.stringify(idle));
    assert.ok(idle.branch.l-idle.title.r<10, 'no extra reserved gap: '+JSON.stringify(idle));
    if (shots && id==='a') await row.screenshot({path:path.join(shots,'idle.png')});
    await row.hover({position:{x:15,y:12}});
    const h=await read(row);
    assert.ok(h.branch.l<idle.branch.l && h.title.r<=h.branch.l && h.branch.r<=h.options.l && h.options.l-h.branch.r<10 && h.options.r<=h.pin.l && h.time.w===0 && h.branch.hit && h.options.hit && h.pin.hit,JSON.stringify(h));
    if (shots && id==='a') await row.screenshot({path:path.join(shots,'hover.png')});
    await row.locator('.sidebar-branch-indicator').focus(); await page.mouse.move(700,300);
    assert.equal((await read(row)).time.w,0);
    assert.ok((await page.locator('#sidebar-branch-popover').textContent()).includes('fix/right-panel-dock-width'));
    await row.locator('.sidebar-branch-indicator').blur();
    await page.waitForFunction(()=>!document.querySelector('#sidebar-branch-popover.is-visible'));
  }
  await page.setViewportSize({width:860,height:720});
  const narrow=await read(page.locator('[data-session-id=a]'));
  assert.ok(narrow.time.w===0 && narrow.options.w>0 && narrow.branch.r<=narrow.options.l,JSON.stringify(narrow));
  await page.evaluate(async()=>{
    let calls=0; const test={id:'cache'}; window.fetch=async()=>({ok:true,json:async()=>({sessions:[{sessionId:'cache',connected:++calls>1,branch:'fix/new'}]})});
    const refresh=async()=>{ensureSidebarBranchMetadata([test]);await _sidebarBranchMetadataRequest;};
    await refresh(); await refresh(); if(calls!==1 || _sidebarBranchMetadataForSession(test)) throw Error('negative cache');
    _sidebarBranchMetadata.get('cache').expires=0; await refresh(); if(_sidebarBranchMetadataForSession(test)?.branch!=='fix/new') throw Error('stale branch miss');
  });
  assert.deepEqual(errors,[]); console.log('PASS compact sidebar: idle/hover/focus, pinned/nested, short and long titles, narrow controls, refreshed branch');
} finally { await browser.close(); fs.rmSync(dir,{recursive:true,force:true}); }
