import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = file => readFileSync(new URL('../web-ui/src/'+file,import.meta.url),'utf8');
const models = source('settings/models-page.js');
const provider = source('pages/settings/provider-models.js');
const mobile = source('mobile/mobile-settings.js');
function fn(text, name, context) {
  const start = text.indexOf('function '+name+'(');
  assert.ok(start >= 0,name);
  return vm.runInNewContext('('+text.slice(start,text.indexOf('\n}',start)+2)+')',context);
}
const box = {id:'settings-astra-low-verbosity', checked:true};
const main = {provider:'openai_codex',model:'gpt-6.3-astra',source:'live'};
const connected = ['openai', 'openai_codex'];
const changes = [];
const blank = () => '';
const env = {
  $:id=>id===box.id?box:null, mainChat:()=>main, connectedProviders:()=>connected, effortOptions:()=>[], supportsFastSpeed:()=>false,
  skSwitch:opts=>opts.attrs+'='+opts.checked, skRow:opts=>opts.control, skCard:html=>html, skSection:blank,
  pickTrigger:blank,renderMemoryRows:blank,fieldOriginals:new Map(),deps:{},tracker:{track:(...args)=>changes.push(args)},
};
assert.doesNotMatch(fn(models,'renderMain',env)(),/data-astra-concise/);
assert.match(models,/renderMain\(\) : ''\) \+ renderAstraPreference\(\) \+ renderAccounts\(\)/);
const render = fn(models,'renderAstraPreference',env);
assert.match(render(),/data-astra-concise=true/);
fn(models,'onSwitch',env)({target:{matches:q=>q==='[data-astra-concise]'},detail:{checked:false}});
assert.equal(box.checked,false);
assert.deepEqual(changes[0].slice(-2),[true,false]);
assert.match(render(),/data-astra-concise=false/);
// A per-chat Codex override remains configurable with a different saved route.
main.model='gpt-6.1-sol';
assert.match(render(),/data-astra-concise=false/);
main.model='gpt-6.3-astra';
main.provider='openai';
assert.match(render(),/data-astra-concise=false/);
connected.pop();
assert.doesNotMatch(render(),/data-astra-concise/);
assert.match(provider,/s.checked = pc.openai_codex\?\.astra_low_verbosity !== false/);
assert.match(provider,/providers.openai_codex.astra_low_verbosity = concise.checked/);
const fields = fn(mobile,'renderProviderFields',{
  modelInputId:blank, endpointInputId:blank, apiKeyInputId:blank, effortInputId:blank, field:blank,
  select:blank,modelOptions:blank,modelsForProvider:blank,effortOptions:()=>[],supportsFastSpeed:()=>false,
  toggleRow:(id,label,on)=>id+'='+on,
});
assert.match(fields('openai_codex',{model:'gpt-6-astra'}),/pm-astra-options" >pm-astra-concise=true/);
assert.match(fields('openai_codex',{model:'gpt-6.3-astra',astra_low_verbosity:false}),/pm-astra-concise=false/);
assert.match(fields('openai_codex',{model:'gpt-6.1-sol'}),/pm-astra-options" hidden/);
console.log('PASS desktop and mobile Astra visibility, default, off state and dirty tracking');
