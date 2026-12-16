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
console.log('PASS fresh onboarding, configured order, four model links, repeat disclosure and focus');
