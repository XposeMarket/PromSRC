import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const region={textContent:''}, callbacks=[],ctx={window:null,document:{hidden:false,getElementById:()=>region},requestAnimationFrame:fn=>callbacks.push(fn)};ctx.window=ctx;
for(const file of ['index','mobile']) {
 const html=fs.readFileSync(`web-ui/${file}.html`,'utf8');
 assert(!html.includes('id="mobile-root" aria-live='));
 assert.equal((html.match(/id="chat-reply-status"/g)||[]).length,1);
}
const source=fs.readFileSync('web-ui/src/theme-registry.js','utf8');vm.runInNewContext(source.slice(source.indexOf(';(function replyAnnouncements()'),source.indexOf('// Paint the saved theme')),ctx);
let visible=true;const a={},b={};
const send=(id)=>ctx.announceChatReply(id,()=>visible);
send(a);send(a);assert.equal(callbacks.length,1);callbacks.shift()();assert.equal(region.textContent,'Reply ready.');
send(b);visible=false;callbacks.shift()();assert.equal(region.textContent,'');visible=true;send(b);assert.equal(callbacks.length,0);
ctx.document.hidden=true;send({});assert.equal(callbacks.length,0);
console.log('PASS completion once, suppressed on route change, hidden, no app-wide live region');
const phone=fs.readFileSync('web-ui/src/mobile/mobile-chat-page-runtime.js','utf8');
assert.match(phone.match(/<div class="pm-mobile-question-popover"[^>]+>/)?.[0] || '',/aria-live="polite"/);
assert(fs.readFileSync('web-ui/src/mobile/mobile-pages.js','utf8').includes(`class="pm-chat-approval-title"\${pending ? ' role="alert"' : ''}`));
assert(fs.readFileSync('web-ui/index.html','utf8').includes('id="chat-question-popover" aria-live="polite"'));
for (const [file, start, reveal] of [['pages/ChatPage.js','function syncDesktopQuestionComposerPopover',"host.style.display = 'block'"],['mobile/mobile-pages.js','function _paintMobileQuestionComposerPopover','host.hidden = false']]) {
  const body = fs.readFileSync('web-ui/src/'+file,'utf8').split(start)[1].split('\n}')[0];
  assert(body.indexOf(reveal)>=0 && body.indexOf(reveal)<body.indexOf('host.innerHTML = markup'),file+' exposes question before filling it');
}
