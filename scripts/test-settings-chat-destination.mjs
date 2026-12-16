import assert from 'node:assert/strict';
import fs from 'node:fs';
const html=fs.readFileSync('web-ui/index.html','utf8');
const panel=id=>html.split(`id="settings-panel-${id}"`)[1]?.split('id="settings-panel-')[0] || '';
assert.match(html,/id="settings-tab-chat"[^>]*setSettingsTab\('chat'\)/);
assert.match(panel('system'),/setSettingsTab\('chat'\)/);
assert.match(panel('system'),/id="settings-external-import"/);
for(const id of ['settings-busy-composer-mode','settings-auto-settle-after','settings-auto-settle-custom-date']){
  assert.equal(html.split(`id="${id}"`).length,2);
  assert.ok(panel('chat').includes(`id="${id}"`));
}
const finder=fs.readFileSync('web-ui/src/settings/control-finder.js','utf8');
for(const id of ['settings-busy-composer-mode','settings-auto-settle-after']) assert.ok(finder.includes(`['chat','${id}'`));
console.log('Chat panel owns the original session fields and search targets; General keeps imports and shortcut');
