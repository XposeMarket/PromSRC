'use strict';
const urls = Object.freeze({
  anthropic: 'https://platform.claude.com/spending/billing',
  openai: 'https://platform.openai.com/settings/organization/billing/overview',
});

// Serialized into an isolated world. Only the typed result crosses the boundary.
function inspectBilling(provider, expected, doc, href) {
  if (href !== expected) return { status: 'login' };
  const text = doc.body?.innerText || '';
  if (/just a moment|verify you are human|sign in to continue|log in to continue/i.test(text)) return { status: 'login' };
  const menus = Array.from(doc.querySelectorAll('[aria-haspopup="menu"]')).map(el => el.innerText?.split('\n').map(s => s.trim()).filter(s => s && !/^[\uE000-\uF8FF]+$/.test(s)) || []);
  const claude = provider === 'anthropic';
  const names = menus.filter(a => claude ? a.length === 2 && text.includes(a.join('\n')+'\n') && text.indexOf(a.join('\n')) < text.indexOf('\nBilling\nCredit balance\n') : a.at(-1) === 'Organization' && a.length >= 2);
  const org = claude ? names[0]?.[1] : names[0]?.at(-2);
  const bad = { status: 'unavailable' };
  if (names.length !== 1 || !org || org.length > 100 || /[\x00-\x1f]/.test(org)) return bad;
  const amount = s => /^\$(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}$/.test(s) ? Number(s.replace(/[$,.]/g,'')) : NaN;
  const date = s => s?.match(/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}\b/)?.[0];
  const credits = [];
  if (claude) {
    const paid = [...text.matchAll(/\nBilling\nCredit balance\nPurchased credits[^\n]+\n([^\n]+)\n/g)];
    if (paid.length !== 1) return bad;
    credits.push({ kind: 'Purchased', cents: amount(paid[0][1]) });
    const promo = text.match(/\n(\$[\d,.]+) promotional credit available\b/);
    if (promo || text.includes('Promotional credits granted')) {
      const tables = [...doc.querySelectorAll('table')].filter(t => /Remaining balance[\s\S]*Expires on/.test(t.innerText));
      if (tables.length !== 1) return bad;
      for (const row of tables[0].querySelectorAll('tbody tr')) {
        const cells = [...row.querySelectorAll('td')].map(c => c.innerText.trim());
        if (cells.length < 4) return bad;
        const cents = amount(cells[1].split(' of ')[0]);
        if (cents !== 0) credits.push({ kind: 'Promotional', cents, expires: date(cells[3]) });
      }
      if (promo && amount(promo[1]) !== credits.slice(1).reduce((sum,c) => sum+c.cents,0)) return bad;
    }
  } else {
    const matches = [...text.matchAll(/(?:^|\n)(?:API credit balance|Credit remaining)\n([^\n]+)(?=\n|$)/g)];
    if (matches.length !== 1) return bad;
    const next = text.match(/Next expiration: (\$[\d,.]+) on ([^.\n]+)/);
    credits.push({ kind:'API', cents: amount(matches[0][1]), expires: date(next?.[2]), expiringCents: next ? amount(next[1]) : undefined });
  }
  if (credits.length > 30 || credits.some(c => !Number.isSafeInteger(c.cents) || (c.expiringCents != null && !Number.isSafeInteger(c.expiringCents)))) return bad;
  return { status:'ok', org, credits };
}

let busy = false;
async function readBilling(provider, View, partition) {
  if (!Object.hasOwn(urls,provider) || busy) return { status:'unavailable' };
  const url = urls[provider];
  busy = true;
  let wc, timer, view, redirected = false;
  try {
    view = new View({ webPreferences: { partition, sandbox:true, contextIsolation:true, nodeIntegration:false, disableDialogs:true, backgroundThrottling:false } });
    wc = view.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action:'deny' }));
    const guard = (event, target, _inPlace, main) => {
      if (main !== false && target !== url) { redirected = true; event.preventDefault(); }
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    const sample = async () => {
      await wc.loadURL(url);
      let prior = '';
      const code = `(${inspectBilling.toString()})(${JSON.stringify(provider)},${JSON.stringify(url)},document,location.href)`;
      while (!wc.isDestroyed()) {
        await new Promise(resolve => setTimeout(resolve, 750));
        if (redirected || wc.getURL() !== url) return { status:'login' };
        const value = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
        if (value.status === 'login') return value;
        if (value.status === 'ok' && prior === JSON.stringify(value) && wc.getURL() === url) return value;
        prior = JSON.stringify(value);
      }
      return { status:'unavailable' };
    };
    return await Promise.race([sample(), new Promise(resolve => { timer = setTimeout(() => resolve({ status:'unavailable' }), 19500); })]);
  } catch { return { status:redirected ? 'login' : 'unavailable' }; }
  finally { clearTimeout(timer); busy = false; if (wc && !wc.isDestroyed()) wc.close({ waitForBeforeUnload:false }); }
}
module.exports = { inspectBilling, readBilling, urls };
