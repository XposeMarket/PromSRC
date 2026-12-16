import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const key='prometheus_reading_v1',data=new Map(),attrs=new Map(),listeners={};
const ctx={window:null,document:{documentElement:{setAttribute:(k,v)=>attrs.set(k,v),removeAttribute:k=>attrs.delete(k)},getElementById:()=>null},localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)},addEventListener:(k,fn)=>listeners[k]=fn};ctx.window=ctx;
const source=fs.readFileSync('web-ui/src/theme-registry.js','utf8');
vm.runInNewContext(source.slice(source.indexOf(';(function readingPreferences()')),ctx);
const r=ctx.PROM_READING;
const plain=v=>JSON.parse(JSON.stringify(v)); // values come from the vm realm
assert.equal(attrs.size,0);assert.equal(data.size,0);
assert.deepEqual(plain(Object.keys(r.fields).sort()),['code','size','spacing','width','wrap'],'stage 1 only: fonts and density are a follow-up');
assert.throws(()=>r.save({textFont:'system'},null));assert.throws(()=>r.save({density:'compact'},null));
r.save({size:'19',code:'15',wrap:'wrap'},null);
assert.equal(attrs.get('data-read-size'),'19');assert.equal(attrs.get('data-read-wrap'),'wrap');
const snapshot=data.get(key);assert.throws(()=>r.save({size:'17'},null),/changed/);
assert.throws(()=>r.save({size:'url(evil)'},snapshot));assert.equal(data.get(key),snapshot);
data.set(key,'{"version":2}');listeners.pageshow();assert.equal(attrs.size,0);assert.throws(()=>r.save({},data.get(key)));assert.equal(data.get(key),'{"version":2}');
data.set(key,snapshot);listeners.storage({key});assert.equal(attrs.get('data-read-code'),'15');
r.save({},snapshot);assert.equal(data.size,0);assert.equal(attrs.size,0);
ctx.localStorage.setItem=()=>{throw Error('denied')};assert.throws(()=>r.save({size:'17'},null));assert.equal(attrs.size,0);
console.log('PASS reading defaults, conflict, blocked storage, invalid input, reset and resume');

// Same-version records from other builds (#1281 motion, newer values) keep Reading usable and survive save/reset.
ctx.localStorage.setItem=(k,v)=>data.set(k,v);
const shared=JSON.stringify({version:1,values:{size:'19',motion:'reduce',size2:'x'}});
data.set(key,shared);listeners.pageshow();
assert.equal(attrs.get('data-read-size'),'19','a v1 record with unknown fields still applies its supported choices');
const seen=r.read();assert.deepEqual(plain(seen.values),{size:'19'});assert.deepEqual(plain(seen.extra),{motion:'reduce',size2:'x'});
r.save({size:'22',code:'13'},shared);
assert.deepEqual(JSON.parse(data.get(key)).values,{motion:'reduce',size2:'x',size:'22',code:'13'},'save keeps unknown fields');
r.save({},data.get(key));
assert.deepEqual(JSON.parse(data.get(key)).values,{motion:'reduce',size2:'x'},'reset removes only owned choices');
assert.equal(attrs.size,0);
const newer=JSON.stringify({version:1,values:{size:'24'}});data.set(key,newer);listeners.pageshow();
assert.equal(attrs.size,0,'an unsupported value is not applied');r.save({code:'11'},newer);
assert.deepEqual(JSON.parse(data.get(key)).values,{size:'24',code:'11'},'an unsupported value survives unless this field is set');
r.save({size:'17',code:'11'},data.get(key));assert.deepEqual(JSON.parse(data.get(key)).values,{code:'11',size:'17'},'setting the field here replaces the unsupported value');
const proto='{"version":1,"values":{"__proto__":"kept","size":"15"}}';data.set(key,proto);listeners.pageshow();
assert.ok(Object.hasOwn(r.read().extra,'__proto__'),'an unknown __proto__ key is kept as own data');
r.save({},proto);assert.equal(JSON.parse(data.get(key)).values.__proto__,'kept','reset keeps the unknown __proto__ entry');
assert.ok(Object.hasOwn(JSON.parse(data.get(key)).values,'__proto__'));
data.delete(key);listeners.pageshow();
console.log('PASS unknown same-version fields preserved on save and reset; Reading stays enabled');

// Message rhythm: no Reading rule may change gaps or margins between messages (the Compact 30->34px defect).
const css=fs.readFileSync('web-ui/src/styles/refined-markdown.css','utf8');
const reading=css.slice(css.indexOf('/* Reading overrides are opt-in.'));
for(const rule of reading.split('}')){
  const [selector='',body='']=rule.split('{');
  if(!/data-read-/.test(selector)||/reading-preview/.test(selector))continue;
  assert.doesNotMatch(body,/(^|;)\s*(gap|row-gap|margin[\w-]*|padding[\w-]*)\s*:/,'reading rule changes message spacing: '+selector.trim());
}
assert.doesNotMatch(reading,/read-density|read-textfont|read-codefont|--read-gap/,'no density or font stack rules in stage 1');
console.log('PASS Reading options never change message gaps (Default rhythm kept)');
