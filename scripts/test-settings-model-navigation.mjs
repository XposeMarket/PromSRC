import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../web-ui/src/settings/models-page.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('function sectionLinks('),source.indexOf('let activePicker ='));
assert.ok(code.includes('function jumpToSection('),'section navigation exists');
const seen=[];
const target={getAttribute:()=>target.expanded, expanded:'false',click(){seen.push('open');this.expanded='true'},focus(){seen.push('focus')},scrollIntoView(){seen.push('scroll')}};
const root={querySelector(selector){seen.push(selector);return target}};
const {sectionLinks,jumpToSection}=vm.runInNewContext(code+';({sectionLinks,jumpToSection})',{root});
assert.equal(sectionLinks(false),'');
for(const key of ['defaults','providers','roles','system']){
 assert.ok(sectionLinks(true).includes(`data-model-section="${key}"`));
 target.expanded='false';seen.length=0;jumpToSection(key);jumpToSection(key);
 assert.equal(seen.filter(v=>v==='open').length,['roles','system'].includes(key)?1:0);
 assert.equal(seen.filter(v=>v==='focus').length,2);assert.equal(seen.filter(v=>v==='scroll').length,2);
}
assert.match(source,/showRows \? renderMain\(\) : ''\) \+ renderAccounts\(\)/);
// Mobile WebKit sends pointerdown to a track inside a label, then a change
// directly to the checkbox. It need not send focusin before changing the value.
const handlers = new Map(), changes = [];
const field = { id: 'resume', tagName: 'INPUT', type: 'checkbox', checked: true };
const container = {
  contains: el => el === field,
  addEventListener: (key, fn) => handlers.set(key, fn),
  removeEventListener: (key, fn) => { assert.equal(handlers.get(key), fn); handlers.delete(key); },
};
const track = vm.runInNewContext(source.slice(source.indexOf('function trackStoreFields('), source.indexOf('export function openProviderSheet(')) + ';trackStoreFields', {
  fieldOriginals: new Map(), tracker: { track: (...args) => changes.push(args) }, providerName: () => 'Claude', deps: {},
});
const untrack = track(container, 'anthropic');
const trackTap = { target: { closest: () => ({ control: field }) } };
for (const checked of [false, true]) {
  handlers.get('pointerdown')(trackTap);
  field.checked = checked;
  handlers.get('change')({ target: field, isTrusted: false });
  handlers.get('change')({ target: field, isTrusted: true });
}
assert.deepEqual(changes.map(args => args.slice(2)), [[true, false], [true, true]]);
untrack();
assert.equal(handlers.size, 0);
console.log('PASS fresh onboarding, configured order, four model links, repeat disclosure and focus');
