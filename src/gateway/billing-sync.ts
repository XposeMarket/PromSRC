import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const providers = ['anthropic','openai'] as const;
type Provider = typeof providers[number];
type Credit = {kind:'Purchased'|'Promotional'|'API'; cents:number; expires?:string; expiringCents?:number};
type Entry = {accountId?:string; org?:string; credits?:Credit[]; checked?:number; attempted?:number; status:string; enabled:boolean};
type State = Partial<Record<Provider,Entry>>;
const minute = 60000;
const validMoney = (n:unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
function clean(p:Provider, value:any): Pick<Entry,'org'|'credits'> | null {
  if (typeof value?.org !== 'string' || !value.org.trim() || value.org.length > 100 || /[\x00-\x1f]/.test(value.org)) return null;
  if (!Array.isArray(value.credits) || !value.credits.length || value.credits.length > (p === 'openai' ? 1 : 30)) return null;
  const credits:Credit[] = [];
  for (const c of value.credits) {
    if (!validMoney(c?.cents) || c.kind !== (p === 'openai' ? 'API' : credits.length ? 'Promotional' : 'Purchased')) return null;
    if (c.expiringCents != null && !validMoney(c.expiringCents)) return null;
    credits.push({kind:c.kind,cents:c.cents,expires:typeof c.expires === 'string' && /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(c.expires) ? c.expires : undefined,expiringCents:c.expiringCents});
  }
  return {org:value.org,credits};
}
export function createBillingSync(d:{dir:string; owner:()=>string|null; available:()=>boolean; read:(p:Provider)=>Promise<any>; active:()=>Promise<Set<string>>; now:()=>number}) {
  let owner:string|null = null, state:State = {}, file = '', running = false;
  const cooldown = new Map<string,number>();
  function load() {
    const id = d.owner();
    if (id !== owner) {
      owner = id; state = {};
      if (!id) return false;
      file = path.join(d.dir,`billing-main-${createHash('sha256').update(id).digest('hex')}.json`);
      try {
        const data = JSON.parse(fs.readFileSync(file,'utf8'));
        for (const p of providers) {
          const item = data[p], snapshot = clean(p,item);
          if (item?.enabled === true && snapshot && validMoney(item.checked) && validMoney(item.attempted)) {
            state[p] = {...snapshot,accountId:typeof item.accountId === 'string' ? item.accountId : undefined,enabled:true,checked:item.checked,attempted:item.attempted,status:['ok','login','mismatch','unavailable'].includes(item.status) ? item.status : 'unavailable'};
          }
        }
      } catch (e:any) { if (e.code !== 'ENOENT') { owner = null; throw e; } }
    }
    return !!id;
  }
  function save(next:State) {
    const tmp = file+'.'+randomUUID();
    const durable = Object.fromEntries(Object.entries(next).filter(([,v]) => v.enabled));
    try { fs.writeFileSync(tmp,JSON.stringify(durable),{mode:0o600,flag:'wx'}); fs.renameSync(tmp,file); }
    finally { try { fs.unlinkSync(tmp); } catch {} }
    state = next;
  }
  function view() {
    if (!load()) return {desktop:false,items:{} as State,signedOut:true};
    const items:State = {};
    for (const p of providers) {
      const item = state[p];
      if (item && (item.enabled || d.now()-(item.attempted || 0)<10*minute)) items[p] = {...item,status:item.status === 'ok' && d.now()-(item.checked || 0)>121*minute ? 'stale' : item.status};
    }
    return {desktop:d.available(),items};
  }
  async function refresh(p:Provider) {
    const item = state[p];
    const key = `${owner}:${p}`;
    if (!d.available()) return 'desktop';
    if (running) return 'busy';
    if (d.now()-Math.max(cooldown.get(key) || 0,item?.attempted || 0)<minute) return 'cooldown';
    const started = d.now(), id = owner;
    cooldown.set(key,started); running = true;
    try {
      const result = await d.read(p).catch(() => null);
      if (!load() || id !== owner || state[p] !== item) return 'cancelled';
      const snapshot = result?.status === 'ok' && clean(p,result);
      const status = !snapshot ? (result?.status === 'login' ? 'login' : 'unavailable') : item?.enabled && item.org !== snapshot.org ? 'mismatch' : 'ok';
      const next:Entry = {enabled:false,...item,status,attempted:started};
      if (status === 'ok') Object.assign(next,snapshot,{checked:d.now()});
      if (next.enabled) save({...state,[p]:next}); else state[p] = next;
      return status;
    } finally { running = false; }
  }
  async function action(provider:unknown, op:unknown, org?:unknown, accountId?:string) {
    if (!load() || !providers.includes(provider as Provider)) throw Error('Invalid provider');
    const p = provider as Provider, item = state[p];
    if (op === 'disconnect') { const next = {...state}; delete next[p]; save(next); return 'off'; }
    if (op === 'enable' && item && !item.enabled && item.status === 'ok' && item.org === org && d.now()-(item.checked || 0)<10*minute) {
      save({...state,[p]:{...item,accountId,enabled:true}}); return 'enabled';
    }
    if (op !== 'refresh') throw Error('Invalid action');
    if (!item) state[p] = {status:'pending',enabled:false};
    return refresh(p);
  }
  async function tick() {
    if (!load() || !d.available() || running) return;
    const due = providers.filter(p => { const v = state[p]; return v?.enabled && !['login','mismatch'].includes(v.status) && d.now()-(v.attempted || 0)>=15*minute; });
    if (!due.length) return;
    const initial = state, active = await d.active();
    for (const p of due) {
      if (!load() || state[p] !== initial[p]) continue;
      const v = state[p]!;
      if (d.now()-(v.attempted || 0)>=(active.has(p) && v.status === 'ok' ? 15 : 120)*minute) await refresh(p);
    }
  }
  return {view,action,tick};
}
