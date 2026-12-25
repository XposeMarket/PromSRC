import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
const root = path.resolve(process.env.SOURCES_BUILT === '1' ? 'generated/public-web-ui' : 'web-ui'), origin = 'http://localhost:38127';
const file = { id:'notes', path:'/project/notes.md', displayPath:'notes.md', repoRoot:'/project', status:'modified', insertions:2, deletions:1 };
const repo = { name:'Atlas', branch:'main', vcs:{kind:'git'}, commits:[] };
const errors = [], scopes = [], browser = await chromium.launch();
try {
 for (const width of [390,320]) {
  const page = await browser.newPage({ viewport:{width,height:width===390?844:568}, isMobile:true, hasTouch:true, serviceWorkers:'block' });
  page.setDefaultTimeout(10000); page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  await page.addInitScript(() => { localStorage.setItem('pm_device_token','fixture'); localStorage.setItem('pm_force_mobile','1'); });
  let rev = 0, fail = false;
  await page.route('**/*', r => {
    const u = new URL(r.request().url()), p = u.pathname;
    if(u.origin !== origin) return r.abort();
    if(p.startsWith('/api/')) {
      let json = {success:true,sessions:[],projects:[],items:[],tasks:[],agents:[],gateways:[]};
      if(p.endsWith('/resources')) { const sid=decodeURIComponent(p.split('/')[3]); json={resources:[{id:'r1',threadId:sid,kind:'file',origin:'user_upload',title:`Design notes ${rev}`,locator:{path:'notes.md'}},{id:'r2',threadId:'different-chat',title:'Other thread secret'}]}; }
      if(p==='/api/coding/session') json={session:{root:'/project'}};
      if(p==='/api/coding/context') { assert.equal(u.searchParams.get('root'),'/project'); scopes.push(u.searchParams.get('scope')); if(fail)return r.fulfill({status:503,json:{error:'Offline'}}); json={root:'/project',roots:[{root:'/project',repository:repo,files:[file]}],files:[file]}; }
      if(p==='/api/processes') json={runs:[]};
      if(p==='/api/background') json={statuses:[{id:'run1',spawnerSessionId:u.searchParams.get('sessionId'),agentName:'Iris',state:'completed',promptPreview:'Review layout',result:'Verified'}]};
      if(p==='/api/coding/diff') json={diff:'@@ -1 +1 @@\n-before\n+after'};
      return r.fulfill({json});
    }
    const target = path.join(root, p.startsWith('/mobile') && !p.includes('.') ? 'mobile.html' : p);
    return fs.existsSync(target)&&fs.statSync(target).isFile()?r.fulfill({path:target, ...(p.endsWith('.mjs')?{contentType:'text/javascript'}:{})}):r.fulfill({status:404});
  });
  await page.goto(origin+'/mobile/chat');
  const more = page.getByRole('button',{name:'More',exact:true}).first(); await more.tap({force:true});
  const menu=page.locator('#pm-chat-settings-popover'); assert.equal(await menu.getByRole('button',{name:/^(Files|Resources)$/}).count(),0);
  await menu.getByRole('button',{name:'Sources',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'Sources',exact:true});
  try { await panel.getByText('Design notes 0',{exact:true}).waitFor(); } catch(e) { console.error((await page.locator('body').innerText()).slice(-1400)); throw e; }
  const nav=panel.locator('nav'); assert.equal(await nav.locator('button').count(),4);
  assert.doesNotMatch(await panel.innerText(),/Other thread secret|Save current page/);
  await panel.getByText('main',{exact:true}).first().waitFor();
  await panel.evaluate(d => Promise.all(d.getAnimations().map(a => a.finished)));

  assert(await panel.evaluate(d=>{const b=d.getBoundingClientRect();return b.width<=innerWidth&&b.right<=innerWidth+1&&b.top>=0&&b.bottom<=innerHeight+1&&d.scrollWidth<=d.clientWidth+1;}));
  const controls = await panel.locator('header button, nav button').evaluateAll(els=>els.map(el=>{const b=el.getBoundingClientRect();return {w:b.width,h:b.height,label:el.innerText||el.ariaLabel};}));
  assert(controls.every(b=>b.w>=44 && b.h>=44),JSON.stringify(controls));
  assert(await panel.evaluate(d=>d.querySelector('.dock-env .chev').getBoundingClientRect().right < d.getBoundingClientRect().right-5));
  const shot=async name=>{if(process.env.SOURCES_SHOTS){fs.mkdirSync(process.env.SOURCES_SHOTS,{recursive:true});await page.screenshot({path:path.join(process.env.SOURCES_SHOTS,name+'.png')});}};
  await shot(width===390?'mobile-sources':'mobile-sources-320');
  await panel.getByRole('button',{name:'Project',exact:true}).click();
  await nav.getByRole('button',{name:/Timeline/}).click(); await panel.locator('summary').filter({hasText:'Iris'}).click();
  await panel.getByText('Verified',{exact:true}).waitFor(); if(width===390) await shot('mobile-sources-timeline');
  await nav.getByRole('button',{name:/Files/}).click(); if(width===390) await shot('mobile-sources-files'); await panel.getByRole('button',{name:'Filter sources',exact:true}).click();
  await panel.getByRole('searchbox').fill('no such file'); assert.equal(await panel.locator('[data-source-item]').count(),0);
  await panel.getByRole('searchbox').fill(''); await panel.locator('[data-source-item="workspace-file:notes"]').click();
  await panel.locator('.coding-diff-view').getByText('after',{exact:false}).first().waitFor(); await panel.locator('button[data-coding-diff-close]').click();
  await nav.getByRole('button',{name:/Git/}).click(); await panel.getByText('Working copy vs HEAD',{exact:true}).first().waitFor(); if(width===390) await shot('mobile-sources-git');
  fail=true; await panel.getByRole('button',{name:'Refresh sources'}).click(); await panel.getByText('Environment unavailable').waitFor();
  rev++;fail=false;await panel.getByRole('button',{name:'Retry workspace'}).click();await panel.getByText('Repository',{exact:true}).first().waitFor();
  await panel.getByRole('button',{name:'Close sources'}).tap(); await panel.waitFor({state:'hidden'}); await more.focus(); await more.press('Enter'); await menu.getByRole('button',{name:'Sources',exact:true}).click();
  await panel.getByText('Design notes 1',{exact:true}).waitFor(); await page.keyboard.press('Escape'); await panel.waitFor({state:'hidden'});
  assert(scopes.includes('project')); await page.close(); console.log(`${width}px: More → Sources, all four tabs, scope, filter, nested diff, retry and reopen passed`);
 }
 assert.deepEqual(errors,[]);
}finally{await browser.close();}
