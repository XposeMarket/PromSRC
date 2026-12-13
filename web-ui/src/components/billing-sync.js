import { api } from '../api.js';
const sources = {
  anthropic: ['Claude', 'https://platform.claude.com/spending/billing'],
  openai: ['OpenAI', 'https://platform.openai.com/settings/organization/billing/overview'],
};
const messages = { login:'Sign in again in the desktop Prometheus browser.', mismatch:'Different organization selected. Restore the original or disconnect first.', unavailable:'Could not verify the billing page.', stale:'Sync overdue.', pending:'Checking…' };
const money = cents => (cents/100).toLocaleString('en-US',{style:'currency',currency:'USD'});
function add(parent,tag,text,cls) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  parent.append(node); return node;
}
export function mountBillingSync(anchor) {
  if (!anchor) return;
  if (anchor.nextElementSibling?.matches('.bill-sync')) { anchor.nextElementSibling.reloadBalances(); return; }
  const root = document.createElement('section'); root.className = 'bill-sync'; anchor.after(root);
  add(root,'h3','API credits');
  const note = add(root,'p','');
  const list = add(root,'div','','hub-providers-grid');
  const live = add(root,'p',''); live.setAttribute('role','status');
  let busy = false;
  async function update(provider,action,org,accountId) {
    if (busy) return;
    busy = true;
    if (action) live.textContent = action === 'refresh' ? 'Checking the billing page…' : 'Updating…';
    try {
      const data = await api('/api/usage/balances'+(action ? '/refresh' : ''),action ? {method:'POST',body:JSON.stringify({provider,action,org,accountId}),timeoutMs:26000} : {});
      if (!data?.items) throw Error();
      live.textContent = ({busy:'Another check is running. Try again shortly.',cooldown:'Wait one minute between checks.',enabled:'Silent sync enabled.',off:'Disconnected. Saved balance removed.'})[data.result] || '';
      note.textContent = data.signedOut ? 'Sign in to Prometheus to check credits.' : !data.desktop ? 'Open the desktop app to sync. Saved amounts may be out of date.' : 'Uses the organization selected in your desktop Prometheus browser. Checks every 15 min during API use, every 2 hr otherwise.';
      list.replaceChildren();
      if (data.signedOut) return;
      for (const [p,[name,url]] of Object.entries(sources)) {
        const v = data.items[p];
        const row = add(list,'div','','usage-provider-card');
        const head = add(row,'div','','usage-provider-head');
        add(head,'strong',name); add(head,'small',v?.enabled ? 'Sync on' : 'Sync off');
        if (v?.org) add(row,'span',v.org);
        if (v?.checked) {
          for (const c of v.credits) {
            const line = add(row,'div','','usage-provider-head');
            add(line,'span',c.kind+' remaining'); add(line,'b',money(c.cents));
            if (c.expires) add(row,'small',`${c.expiringCents != null ? money(c.expiringCents)+' expires' : 'Expires'} ${c.expires}`);
          }
          add(row,'small',`${v.status !== 'ok' || !data.desktop ? 'Stale · ' : ''}Checked ${new Date(v.checked).toLocaleString()}`);
        }
        if (messages[v?.status]) add(row,'span',messages[v.status]);
        const keys = data.accounts?.[p] || [];
        let select;
        if (v?.enabled) add(row,'small',keys.find(k => k.id === v.accountId)?.label || 'Hub only · disconnect and enable again to link a key');
        else if (v?.status === 'ok' && keys.length) {
          const label = add(row,'label','Show in chat for: ');
          select = add(label,'select','');
          if (keys.length > 1) select.add(new Option('Choose API account',''));
          for (const k of keys) select.add(new Option(k.label,k.id));
          select.onchange = () => { live.textContent = ''; };
        }
        const buttons = add(row,'div','','hu-controls');
        const button = (text,op) => {
          const b = add(buttons,'button',text); b.type = 'button';
          b.onclick = () => {
            if (op === 'enable' && keys.length > 1 && !select?.value) { live.textContent = 'Choose the API account for this organization.'; return; }
            update(p,op,v?.org,select?.value);
          };
        };
        if (data.desktop && !v?.enabled && v?.status === 'ok') button('Enable for this org','enable');
        if (data.desktop) button(v?.checked ? 'Refresh' : v?.status === 'login' ? 'Recheck login' : 'Check balance','refresh');
        if (v?.enabled || v?.checked) button(v.enabled ? 'Disconnect' : 'Dismiss','disconnect');
        const link = add(buttons,'a',v?.status === 'login' ? 'Reconnect ↗' : 'Billing ↗'); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        if (window.openPrometheusBrowserLink) link.onclick = e => { e.preventDefault(); window.openPrometheusBrowserLink(url); };
      }
    } catch { live.textContent = 'Could not update credits. Any displayed values may be stale.'; }
    finally { busy = false; }
  }
  root.reloadBalances = () => update();
  update();
  const timer = setInterval(() => {
    if (!root.isConnected) { clearInterval(timer); return; }
    if (!document.hidden && root.getClientRects().length && !root.contains(document.activeElement)) update();
  },60000);
}
