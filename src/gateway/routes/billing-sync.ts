import type { Router } from 'express';
import { getConfig } from '../../config/config';
import { readModelUsageTotalsSince } from '../../providers/model-usage';
import { createBillingSync } from '../billing-sync';
import { callInHouseBrowser, isInHouseBrowserAvailable } from '../browser/inhouse';
import { getCurrentUserId, hasAccountSession, isAccountRequired } from './account.router';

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
  router.get('/api/usage/balances',(_req,res) => { res.set('Cache-Control','no-store').json(sync.view()); });
  router.post('/api/usage/balances/refresh',async (req,res) => {
    res.set('Cache-Control','no-store');
    if (!req.is('application/json')) { res.sendStatus(415); return; }
    try {
      const result = await sync.action(req.body?.provider,req.body?.action,req.body?.org);
      res.json({result,...sync.view()});
    } catch { res.status(400).json({error:'Could not update credit sync. Refresh and try again.'}); }
  });
}
