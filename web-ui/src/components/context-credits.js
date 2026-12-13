// Consume only cached balances. Never open a provider page from the composer.
export function contextCredit(data, provider, account) {
  if (!['anthropic','openai'].includes(provider)) return null;
  const key = data?.credits?.find(c => c.provider === provider && (account ? c.id === account : c.primary));
  if (!key) return null;
  if (!key.checked || !Number.isSafeInteger(key.cents)) return {title:'API credits',detail:`${key.label} · Link in Hub → API credits`};
  const age = Math.max(0, Math.floor((Date.now()-key.checked)/60000));
  const when = age < 1 ? 'just now' : age < 60 ? `${age}m ago` : age < 1440 ? `${Math.floor(age/60)}h ago` : `${Math.floor(age/1440)}d ago`;
  const stale = key.stale || age >= 121;
  return {title:`API credits · $${(key.cents/100).toFixed(2)} ${stale ? 'last known' : 'left'}`,detail:`${key.org} · ${stale ? 'Stale · ' : ''}${when}`};
}
export function paintCredit(body,wrap,credit) {
  const title = document.createElement('strong'), detail = document.createElement('div');
  title.textContent = credit.title;
  detail.textContent = credit.detail;
  detail.style.cssText = 'color:var(--muted);font-size:12px;overflow-wrap:anywhere;margin-top:3px';
  body.replaceChildren(title,detail); wrap.hidden = false;
}
