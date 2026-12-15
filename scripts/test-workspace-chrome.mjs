import fs from 'node:fs';
import assert from 'node:assert/strict';
const css=name=>fs.readFileSync(new URL('../web-ui/src/styles/'+name+'.css',import.meta.url),'utf8');
assert.match(css('right-panel-tabs'),/#canvas-panel :is\([^)]*\.rp-browser-rail button[^)]*\):focus-visible\s*\{[^}]*outline: 2px/);
const mobile=css('mobile');
for (const selector of ['.pm-canvas-sheet-close-btn','.pm-canvas-sheet-tab','.pm-creative-modeswitch button']) {
 const rule=mobile.split(selector+' {')[1]?.split('}')[0];
 assert(rule?.includes('44px'),selector);
}
console.log('PASS scoped panel focus and phone workspace target sizes');
const strip=fs.readFileSync(new URL('../web-ui/src/features/right-panel/right-panel-tabs.js',import.meta.url),'utf8');
assert.match(strip,/role="tab" tabindex=/);
for(const key of ['ArrowRight','ArrowLeft','Home','End','Enter']) assert(strip.includes(`'${key}'`));
for(const cls of ['.rp-tab-x','.rp-tab-add']) assert(css('right-panel-tabs').split('\n').some(line=>line.includes(cls)&&line.includes(':focus-visible')));
