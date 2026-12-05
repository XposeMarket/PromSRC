// Measure the actual renderers, not a parallel markup implementation. No network data or live decisions.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { renderInteractiveCard, INTERACTIVE_FENCES } from '../web-ui/src/cards/cards-interactive.js';
import { renderDataCard, DATA_CARD_TYPES } from '../web-ui/src/cards/cards-data.js';
import { CARD_CSS } from '../web-ui/src/cards/cards-styles.js';
const items = [{title:'Sample',url:'https://example.test/sample'}];
const sample = {title:'Sample',question:'Which unit measures time?',questions:[{question:'Which unit measures time?',options:['Second','Meter'],answer:0}],cards:[{front:'Day',back:'24 hours'}],options:['Second','Meter'],items:['Continue'],text:'Sample',when:'Tomorrow',value:3,from:'mi',to:'km',expression:'2+2'};
const data = {items,base:'USD',rates:{EUR:0.9},zones:[{label:'UTC',timeZone:'UTC'}],games:[{away:{name:'Away'},home:{name:'Home'}}],player:{name:'Player'},groups:[{name:'Group',rows:[{name:'Team'}]}],places:[{name:'Place'}],products:[{title:'A'},{title:'B'}]};
const cards = [...INTERACTIVE_FENCES.map(k=>[k,renderInteractiveCard(k,k,JSON.stringify(sample))]), ...DATA_CARD_TYPES.map(type=>[type,renderDataCard({...data,type})])];
const css = process.env.RHYTHM_REF ? execFileSync('git',['show',`${process.env.RHYTHM_REF}:web-ui/src/cards/cards-styles.js`],{encoding:'utf8'}).split('`')[1] : CARD_CSS;
const browser = await chromium.launch();
try {
 const page=await browser.newPage(); await page.route('**/*',r=>r.abort());
 for(const width of [320,390,1440]) {
  await page.setViewportSize({width,height:850});
  await page.setContent(cards.map(([k,html])=>`<section data-case="${k}">${html}</section>`).join(''));
  await page.addStyleTag({content:fs.readFileSync('web-ui/src/styles/themes.css','utf8')});
  await page.addStyleTag({content:css});
  for(const skin of ['gray','p1','poseidon']) {
   await page.evaluate(s=>document.documentElement.dataset.skin=s,skin);
   const result=await page.evaluate(()=>Array.from(document.querySelectorAll('[data-case]'),e=>{const card=e.firstElementChild,s=getComputedStyle(card);return {k:e.dataset.case,valid:!card.matches('.pc-error'),boxed:card.matches('.pcx'),radius:s.borderTopLeftRadius,width:card.getBoundingClientRect().width,row:card.querySelector('.pc-opt')?.getBoundingClientRect().height}}));
   for(const r of result){assert.ok(r.valid,`invalid ${r.k} fixture`);if(r.boxed)assert.equal(r.radius,'12px',`${width}/${skin}/${r.k}`);assert.ok(r.width<=width,`${r.k} overflow`);if(r.row)assert.ok(r.row>=44);}
  }
 }
 console.log(`PASS: ${cards.length} registered card types across 3 widths and 3 skin settings`);
} finally {await browser.close();}
