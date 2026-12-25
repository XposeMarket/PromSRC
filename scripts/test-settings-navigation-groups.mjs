import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { readPageSource } from './lib/page-source.cjs';
const read=f=>readPageSource(new URL('../web-ui/'+f,import.meta.url));
const nav=read('index.html').split('id="settings-tabstrip"')[1].split('</aside>')[0];
const groups={}; let group;
for(const match of nav.matchAll(/settings-nav-group-label">([^<]+)|id="settings-tab-([\w-]+)"/g)) {
  if(match[1])group=groups[match[1]]=[];else group.push(match[2]);
}
assert.deepEqual(groups,{Personal:['system','appearance','chat','notifications'],Intelligence:['models','agents','heartbeat'],Connections:['search','shortcuts','integrations','channels','pairing'],System:['security','storage','developer']});
for(const [tab,query] of Object.entries({search:'browser',shortcuts:'keyboard',pairing:'pairing',integrations:'mcp',security:'permissions',channels:'notifications'}))assert.match(nav,new RegExp(`settings-tab-${tab}"[^>]+data-settings-search="[^"]*${query}`));
assert.match(read('src/pages/SettingsPage.js'),/insertBefore\(tab, modelTab\.previousElementSibling\)/);
assert.match(read('src/settings/settings-mobile-nav.js'),/node\.dataset\.settingsHint/);
console.log('PASS shared Settings groups, voice before Intelligence, aliases and phone hints');
