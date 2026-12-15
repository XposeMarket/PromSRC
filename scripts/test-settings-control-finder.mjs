import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { searchControls } from '../web-ui/src/settings/control-finder.js';
const html=readFileSync(new URL('../web-ui/index.html',import.meta.url),'utf8');
const ids=new Set();
for(const [q,id] of [['steer','settings-busy-composer-mode'],['loading words','appearance-loading-words'],['profile browser','settings-browser-profile-default'],['allowed folders','settings-allowed-paths'],['auto settle','settings-auto-settle-after']])assert.ok(searchControls(q).some(x=>x.id===id),q);
for(const x of searchControls('',true)){
 assert.ok(!ids.has(x.id));ids.add(x.id);
 if(x.id.startsWith('settings-inapp-')){
   assert.equal(x.tab,'search');
   assert.ok(readFileSync(new URL('../web-ui/src/features/browser-settings/inapp-browser-settings.js',import.meta.url),'utf8').includes(`id="${x.id}"`));
   continue;
 }
 assert.ok(html.split(`id="settings-panel-${x.tab}"`)[1]?.split('id="settings-panel-')[0].includes(`id="${x.id}"`),x.id);
}
assert.ok(ids.size>15);
for(const q of ['','   ','not-a-setting-987','<script>','my-secret-token'])assert.deepEqual(searchControls(q),[]);
console.log('PASS static setting destinations, aliases, reordered terms, blank/unknown search');
