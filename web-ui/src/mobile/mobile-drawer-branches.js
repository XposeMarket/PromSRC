// Same glyph and working-tree semantics as renderSidebarBranchIndicator.
const glyph = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5" r="2.25"></circle><circle cx="18" cy="19" r="2.25"></circle><circle cx="18" cy="5" r="2.25"></circle><path d="M6 7.25v5.25a4.5 4.5 0 0 0 4.5 4.5H18M6 7.25v1.5A4.5 4.5 0 0 0 10.5 13H18V7.25"></path></svg>';

function paint(row, data) {
  const old = row.nextElementSibling?.matches('.pm-drawer-branch') ? row.nextElementSibling : null;
  if (!data) {
    row.querySelector('.pm-branch-mark')?.remove();
    return old?.remove();
  }
  const project = data.projectName || data.repositoryName || 'Workspace';
  const label = `Working on ${project}, branch ${data.branch}`;
  if (old?.getAttribute('aria-label') === label) return;
  old?.remove();
  const icon = document.createElement('button');
  icon.className = 'pm-drawer-branch';
  // Keep the accessible action outside the chat button. The visible mark
  // shares the actual time's flex line, including in multi-line search hits.
  const mark = document.createElement('span');
  mark.className = 'pm-branch-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.innerHTML = glyph;
  mark.onpointerdown = event => event.stopPropagation();
  mark.onclick = event => {
    event.stopPropagation();
    event.preventDefault();
    icon.click();
  };
  row.querySelector('.pm-branch-mark')?.remove();
  const meta = row.querySelector('.pm-session-time') || row.querySelector('.pm-session-row-meta');
  const computer = row.querySelector('.computer-mark');
  if (computer) computer.after(mark);
  else if (meta) meta.prepend(mark);
  else row.querySelector('.pm-session-row-top')?.append(mark);
  icon.type = 'button';
  icon.setAttribute('aria-haspopup', 'dialog');
  icon.setAttribute('aria-label', label);
  icon.title = label;
  icon.onclick = event => {
    event.stopPropagation();
    event.preventDefault();
    const dialog = document.createElement('dialog');
    dialog.className = 'pm-branch-detail';
    dialog.setAttribute('aria-label', label);
    dialog.innerHTML = '<strong></strong><code></code><button type="button">Done</button>';
    dialog.querySelector('strong').textContent = project;
    dialog.querySelector('code').textContent = data.branch;
    dialog.onclick = e => { if (e.target === dialog || e.target.tagName === 'BUTTON') dialog.close(); };
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  };
  row.after(icon);
}

export function createDrawerBranches({ parseTargetNamespacedId, mobileGatewayFetch, gatewayFetchJson, getGateway, scope }) {
  const cache = new Map(), pending = new Map();
  let observer, drawer, epoch = 0;
  function stop() {
    observer?.disconnect();
    observer = null;
    document.querySelector('dialog.pm-branch-detail')?.close();
  }
  function reset() {
    stop();
    epoch++;
    drawer?.querySelectorAll('.pm-drawer-branch, .pm-branch-mark').forEach(icon => icon.remove());
    cache.clear();
    pending.clear();
  }
  async function fetchBatch(gateway, ids, current, version) {
    const path = '/api/coding/session-metadata?' + new URLSearchParams({ sessionIds: ids.join(',') });
    const results = new Map();
    let ttl = 60000;
    try {
      const target = gateway && getGateway(gateway);
      if (gateway && target?.execution?.enabled !== true) throw new Error('Unavailable gateway');
      const data = gateway ? await gatewayFetchJson(target, path) : await mobileGatewayFetch(path);
      for (const item of data.sessions || []) {
        if (item?.connected === true && String(item.branch || '').trim()) {
          const { projectName, repositoryName, branch } = item;
          results.set(item.sessionId, { projectName, repositoryName, branch });
        }
      }
    } catch { ttl = 10000; }
    if (version !== epoch) return;
    for (const id of ids) {
      const key = JSON.stringify([current, gateway, id]);
      const rows = pending.get(key);
      pending.delete(key);
      if (scope() !== current) continue;
      const value = results.get(id);
      cache.set(key, { value, expires: Date.now() + ttl });
      if (cache.size > 500) cache.delete(cache.keys().next().value);
      for (const row of rows || []) if (observer && drawer.contains(row)) paint(row, value);
    }
  }
  function observe(root) {
    observer?.disconnect();
    drawer = root;
    const current = scope();
    observer = new IntersectionObserver((entries, source) => {
      if (observer !== source || current !== scope()) return;
      const groups = new Map();
      for (const { target: row, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        const raw = row.dataset.sessionId;
        const parsed = parseTargetNamespacedId(raw);
        const gateway = parsed?.gatewayId || '';
        const id = parsed?.targetId || raw;
        if (!id || /[,|]/.test(id)) continue;
        const key = JSON.stringify([current, gateway, id]);
        const hit = cache.get(key);
        if (hit?.expires > Date.now()) { paint(row, hit.value); continue; }
        paint(row, null);
        if (pending.has(key)) { pending.get(key).add(row); continue; }
        pending.set(key, new Set([row]));
        if (!groups.has(gateway)) groups.set(gateway, []);
        groups.get(gateway).push(id);
      }
      for (const [gateway, ids] of groups) {
        for (let i = 0; i < ids.length; i += 80) void fetchBatch(gateway, ids.slice(i, i + 80), current, epoch);
      }
    });
    root.querySelectorAll('.pm-session-row[data-session-id]').forEach(row => observer.observe(row));
  }
  return { observe, stop, reset };
}
