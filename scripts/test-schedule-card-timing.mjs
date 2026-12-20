import assert from 'node:assert/strict';
import { scheduleTiming, lastOutcome } from '../web-ui/src/components/schedule-timing.js';
const timing = cron=>scheduleTiming({cron,timezone:'America/New_York'});
for(const [cron,expected] of [['0 9 * * 1-5','Weekdays at 9:00 AM'],['15 0 * * 0,6','Weekends at 12:15 AM'],['5 13 * * 1,3','Mon, Wed at 1:05 PM'],['*/15 * * * *','Every 15 minutes'],['0 12 * * *','Every day at 12:00 PM'],['0 8 1 * *','Monthly on day 1 at 8:00 AM'],['0 * * 1 *','0 * * 1 *'],['* * * * 1','* * * * 1'],['0 0 8 * * *','0 0 8 * * *'],['*/15 * * * 1-5','*/15 * * * 1-5'],['0 25 * * *','0 25 * * *']]) assert.equal(timing(cron),expected+' (America/New_York)');
assert.match(scheduleTiming({run_at:'2026-07-01T16:00:00Z',timezone:'America/New_York'}),/12:00 PM.*America\/New_York/);
assert.equal(scheduleTiming({}),'Manual schedule');assert.equal(lastOutcome({last_error:'private detail'}),'Failed');assert.equal(lastOutcome({last_run:123}), '');
console.log('PASS schedule card cadence, timezone, unknown rules and outcomes');

// Aborts have an explanation in lastError; that is not a second outcome.
import { readFileSync } from 'node:fs';
const page = readFileSync(new URL('../web-ui/src/pages/SchedulePage.js',import.meta.url),'utf8');
const render = new Function('brainStatus','escHtml','_toggleHtml','lastOutcome',page.slice(page.indexOf('function _renderBrainCards()'),page.indexOf('// --- CRON JOB CARDS'))+';return _renderBrainCards();');
for (const outcome of ['aborted','failed','success']) {
  const html = render({thought:{id:'brain_thought',name:'Thought',lastOutcome:outcome,lastError:'Run ended by operator'}},String,()=>'',lastOutcome);
  assert.match(html,/Run ended by operator/);
  assert.deepEqual(html.match(/\b(aborted|failed|completed)\b/gi),[outcome==='success'?'completed':outcome]);
}

// Regression: the schedule-only "New Schedule" header CTA (was white on #f2f2f2 Obsidian ~1.1:1 and white on
// #c15f3c Parchment 4.2:1) must keep >=4.5:1 text contrast on every palette preset, a >=3:1 boundary against
// the page, and a >=44px target. Mirrors the CSS: text var(--pm-text) on var(--pm-surface) (= skin panel), border
// var(--pm-text-soft) = color-mix(text 84%, bg) against var(--pm-bg).
const scheduleCss = readFileSync(new URL('../web-ui/src/styles/mobile-schedule.css',import.meta.url),'utf8');
const ctaRule = scheduleCss.match(/\.pm-title-row \.pm-cta\[aria-label="New schedule"\]\s*\{([^}]*)\}/);
assert.ok(ctaRule,'scoped New Schedule CTA rule exists');
assert.match(ctaRule[1],/min-height:\s*44px/);
assert.match(ctaRule[1],/color:\s*var\(--pm-text\)/);
assert.match(ctaRule[1],/background:\s*var\(--pm-surface\)/);
assert.match(ctaRule[1],/border:\s*1px solid var\(--pm-text-soft\)/);
const relLum = hex => { const c=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255).map(v=>v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4); return 0.2126*c[0]+0.7152*c[1]+0.0722*c[2]; };
const contrast = (a,b) => { const [hi,lo]=[relLum(a),relLum(b)].sort((x,y)=>y-x); return (hi+0.05)/(lo+0.05); };
const mix84 = (text,bg) => '#'+[1,3,5].map(i=>Math.round(parseInt(text.slice(i,i+2),16)*0.84+parseInt(bg.slice(i,i+2),16)*0.16).toString(16).padStart(2,'0')).join('');
const registrySrc = readFileSync(new URL('../web-ui/src/theme-registry.js',import.meta.url),'utf8');
const keys = ['bg','sidebar','panel','text','muted','accent','ink'];
const presets = [...registrySrc.matchAll(/preset\('([^']+)'[\s\S]*?pal\(([^)]*)\)/g)]
  .map(([,id,args])=>({id,...Object.fromEntries(args.split(',').map((v,i)=>[keys[i],v.trim().replace(/'/g,'')]))}));
assert.ok(presets.some(p=>p.id==='obsidian') && presets.some(p=>p.id==='parchment'),'Obsidian and Parchment presets parsed');
const ratios = {};
for (const p of presets) {
  const text = contrast(p.text,p.panel);
  const boundary = contrast(mix84(p.text,p.bg),p.bg);
  ratios[p.id] = { text: +text.toFixed(2), boundary: +boundary.toFixed(2) };
  assert.ok(text>=4.5,`${p.id} CTA text contrast ${ratios[p.id].text} < 4.5`);
  assert.ok(boundary>=3,`${p.id} CTA boundary ${ratios[p.id].boundary} < 3`);
}
console.log('CTA ratios', JSON.stringify({obsidian:ratios.obsidian,parchment:ratios.parchment}));
console.log('PASS schedule-only New Schedule CTA >=4.5:1 text and 3:1 boundary, 44px, on all palette presets');

