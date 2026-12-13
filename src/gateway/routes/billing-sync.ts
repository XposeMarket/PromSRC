import type { Router } from 'express';
import { getConfig } from '../../config/config';
import { readModelUsageTotalsSince } from '../../providers/model-usage';
import { createBillingSync } from '../billing-sync';
import { callInHouseBrowser, isInHouseBrowserAvailable } from '../browser/inhouse';
import { getCurrentUserId, hasAccountSession, isAccountRequired } from './account.router';

export function billingAccounts(llm:any) {
  return Object.fromEntries(['anthropic','openai'].map(p => {
    const cfg = llm?.providers?.[p] || {};
    const rows = Object.entries<any>(cfg.accounts || {});
    if (!rows.length && llm?.providers?.[p]) rows.push(['',cfg]);
    const primary = cfg.defaultAccountId || (llm?.provider === p && llm.accountId) || rows[0]?.[0];
    return [p, rows.filter(([,a]) => a && (p === 'openai' || (a.authType || a.auth_mode || cfg.auth_mode) === 'api_key')).map(([id,a]) => ({id,label:String(a.label || id || 'Default API key'),primary:id === primary}))];
  }));
}

export function mountBillingSync(router:Router, dir:string) {
  const sync = createBillingSync({dir, now:Date.now, available:isInHouseBrowserAvailable,
    owner:() => { const id = getCurrentUserId(); return id ? `user:${id}` : hasAccountSession() || isAccountRequired() ? null : 'local'; },
    read:provider => callInHouseBrowser('billing-snapshot',{provider},21000),
    async active() {
      const window = 15*60000;
      const rows = await readModelUsageTotalsSince(Math.floor(Date.now()/window)*window-window);
      const cfg = (getConfig().getConfig() as any).llm?.providers?.anthropic;
      const used = new Set<string>();
      for (const row of rows) {
        if (!(Date.parse(row.timestamp) >= Date.now()-window)) continue;
        const account = cfg?.accounts?.[row.accountId || cfg?.defaultAccountId];
        if (row.provider === 'openai' || (row.provider === 'anthropic' && (account?.authType === 'api_key' || cfg?.authType === 'api_key' || (!row.accountId && Object.values<any>(cfg?.accounts || {}).some(a => a?.authType === 'api_key'))))) used.add(row.provider);
      }
      return used;
    },
  });
  setInterval(() => { void sync.tick().catch(() => {}); },60000).unref();
  const view = () => ({...sync.view(),accounts:billingAccounts((getConfig().getConfig() as any).llm)});
  router.get('/api/usage/balances',(_req,res) => { res.set('Cache-Control','no-store').json(view()); });
  router.post('/api/usage/balances/refresh',async (req,res) => {
    res.set('Cache-Control','no-store');
    if (!req.is('application/json')) { res.sendStatus(415); return; }
    try {
      const {provider,action,org,accountId} = req.body || {};
      if (action === 'enable' && accountId != null && !view().accounts[provider]?.some(a => a.id === accountId)) throw Error('Unknown account');
      const result = await sync.action(provider,action,org,accountId ?? undefined);
      res.json({result,...view()});
    } catch { res.status(400).json({error:'Could not update credit sync. Refresh and try again.'}); }
  });
  return () => {
    const {items,accounts,desktop} = view();
    return Object.entries(accounts).flatMap(([provider,keys]) => keys.map(key => {
      const v = items[provider as 'anthropic'|'openai'];
      const linked = v?.enabled && v.accountId === key.id && v.checked && v.credits;
      return {provider,...key,...(linked ? {org:v.org,checked:v.checked,stale:!desktop || v.status !== 'ok',cents:v.credits!.reduce((sum,c) => sum+c.cents,0)} : {})};
    }));
  };
}
