import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { mountPicker } from '../web-ui/src/components/effort-picker.js';
import { readPageSource } from './lib/page-source.cjs';
const read = file => readPageSource(new URL('../web-ui/' + file, import.meta.url));
const {document} = parseHTML('<html><body></body></html>');
globalThis.document = document;
for (const [file, fn, prefix] of [['pages/ChatPage.js','renderFileChangesGroup',''],['mobile/mobile-pages.js','_renderMobileFileChangesGroup','pm-']]) {
  const src = read('src/'+file).split('function '+fn+'(')[1].split('\n}')[0];
  const render = Function('renderWorkspaceCheckpointAction','_renderMobileWorkspaceCheckpointAction','renderFileChangeRow','_renderMobileFileChangeRow','escHtml','escapeHtml',`return function(${src}\n}`)(...Array(2).fill(()=>'<button>Undo</button>'),...Array(2).fill(()=>'<div>Path</div>'),String,String);
  const host = document.createElement('div');
  for (const count of [1,4]) {
    host.innerHTML = render({files:Array(count).fill({}), summary:{fileCount:count,insertions:8,deletions:2}});
    const detail = host.querySelector('details.p1-change-log:not([open])');
    assert.ok(detail, file);
    assert.equal(detail.querySelector('summary').textContent.trim(),count===1?'1 file changed':'4 files changed');
    assert.equal(detail.querySelector('.'+prefix+'file-changes-actions button').textContent,'Undo');
    assert.equal(detail.querySelectorAll('.'+prefix+'file-change-list div').length,count);
  }
}
let writes=0;
const host=document.body;
mountPicker(host,{groups:[{name:'Provider',provider:'local',models:[{id:'a',label:'Model'}]}],current:{provider:'local',model:'a'},levels:()=>[{label:'Low',value:'low'},{label:'High',value:'high'}],reasoning:{value:'low'},pick:()=>writes++});
const high=host.querySelector('[data-effort=high]');
high.onfocus();assert.equal(host.querySelector('.ep-hint').textContent,'Preview: High');
high.onblur();assert.equal(host.querySelector('.ep-hint').textContent,'');assert.equal(writes,0);
assert.equal(host.querySelector('[data-effort=low]').getAttribute('aria-pressed'),'true');
console.log('P1 change disclosure, Undo, overflow and non-mutating effort preview passed');
import { resolveWorkspaceFileLinks } from '../web-ui/src/workspace-file-links.js';
const link = '<a href="exports/sample.csv">Results</a>';
assert.match(resolveWorkspaceFileLinks(`<p>${link}</p>`), /data-result-type="CSV"/);
for(const markup of [`<p>Read ${link}</p>`,`<p>${link} in context.</p>`, '<p><a href="https://example.org/test.csv">External</a></p>']) assert.ok(!resolveWorkspaceFileLinks(markup).includes('data-result-type'));
