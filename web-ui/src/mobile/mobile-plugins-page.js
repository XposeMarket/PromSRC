// Mobile Plugins page (replaces the old "More" landing on mobile only).
import { openConnectFlow } from '../features/connectors/connect-flow.js';
import { mountConnectorAccounts } from '../features/connectors/connector-accounts-ui.js';
//
// One alphabetical list of everything the gateway can plug into the model:
// bundled connectors, MCP servers, and plugins imported from Claude Code /
// Codex / Hermes / OpenClaw. Installed items also show as a compact icon row
// at the top. Connecting is delegated to Prom in chat: OAuth callbacks land on
// the PC's loopback listener, so a consent page opened on the phone itself
// cannot complete. Prom opens consent on the PC (system Chrome) instead.
import {
  ICONS,
  escapeHtml,
  pmToast,
  renderMobileHeader,
  wireHeaderActions,
} from './mobile-pages.js';
import { mobileGatewayFetch } from './mobile-api.js';
import { postJson as postJsonConsent } from '../features/secure-access/secure-access-core.js';
import { ensureMobileStyleOwner } from './mobile-style-owners.js';
import { colorLogoStyle, getConnectorLogoUrl } from '../features/connectors/connector-logo-runtime.js';
import { connectorToolDisplay } from '../features/connectors/connector-tool-availability.js';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const INSTALLED_ICON_LIMIT = 6;

const FORMAT_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
});

function monogram(name) {
  const tokens = String(name || '').replace(/[^a-z0-9]+/gi, ' ').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return '?';
  if (tokens.length === 1) return tokens[0].slice(0, 2).toUpperCase();
  return `${tokens[0][0]}${tokens[1][0]}`.toUpperCase();
}

function safeColor(value, fallback = '#8a8f98') {
  const color = String(value || '').trim();
  return /^#[0-9a-f]{3,8}$/i.test(color) ? color : fallback;
}

/** Normalize the three gateway sources into one row shape. Exported for tests. */
export function buildPluginRows({ connectors = [], mcpServers = [], imported = [], hosted = [] } = {}) {
  const rows = [];
  const hostedServerIds = new Set();
  const connectorIds = new Set((Array.isArray(connectors) ? connectors : []).map((c) => String(c?.id || '')));
  for (const entry of Array.isArray(hosted) ? hosted : []) {
    if (!entry?.id || entry.dcr === false) continue;
    const serverId = String(entry.serverId || `hosted-${entry.id}`);
    hostedServerIds.add(serverId);
    const server = mcpServers?.find((item) => item?.id === serverId);
    const connected = server ? server.status === 'connected' : entry.connected === true;
    // A bundled connector with the same id (e.g. vercel) is already connected
    // through its own route; still offer the hosted MCP, but name it clearly.
    const clash = connectorIds.has(String(entry.id));
    rows.push({
      key: `hosted:${entry.id}`,
      kind: 'hosted',
      id: String(entry.id),
      serverId,
      name: clash ? `${entry.name} MCP` : String(entry.name || entry.id),
      desc: String(entry.description || 'Hosted MCP server'),
      category: String(entry.category || ''),
      color: '#8a8f98',
      connected,
      installed: entry.installed === true || !!server,
      needsAttention: !connected && (entry.installed === true || !!server),
      toolCount: connected ? Number(server?.toolCount ?? entry.toolCount ?? 0) : 0,
      permissions: [],
      oneTap: true,
    });
  }
  for (const item of Array.isArray(connectors) ? connectors : []) {
    if (!item?.id) continue;
    const state = item.state || {};
    // A rejected/expired grant: the account is still linked but its tools are off.
    const reauthRequired = state.authState === 'reauth_required';
    const connected = !reauthRequired && (state.connected ?? state.authenticated) === true;
    const runtimeTools = state.runtimeTools ?? state.availableTools ?? state.registeredTools;
    let warning = '';
    if (state.recentAuthFailure) warning = 'Login rejected';
    else if (state.health === 'unavailable') warning = 'Unavailable';
    else if (state.health === 'degraded') warning = 'Degraded';
    else if (connected && state.verified === false && !(state.legacyRuntime && runtimeTools?.length)) warning = 'Needs verification';
    else if (connected && runtimeTools?.length === 0 && (item.ownership?.tools?.length || state.registeredTools?.length)) {
      warning = state.contractVersion === 2 && state.availableTools?.length === 0 && state.registeredTools?.length ? 'Connected · tools off' : 'Tools unavailable';
    }
    // Registered-but-unavailable tools (e.g. connector_slack_search) are not
    // counted as tools connecting unlocks; the sheet lists them as unavailable.
    const toolDisplay = connectorToolDisplay(connected ? runtimeTools ?? item?.ownership?.tools : item?.ownership?.tools);
    rows.push({
      key: `connector:${item.id}`,
      kind: 'connector',
      id: String(item.id),
      name: String(item.name || item.id),
      desc: connected ? String(item.description || '').replace(/^Connect .+? so Prometheus can /i, 'Prometheus can ') : String(item.description || ''),
      category: String(item.category || ''),
      color: safeColor(item?.ui?.color),
      connected,
      reauthRequired,
      warning,
      needsAttention: !!warning || reauthRequired || (!connected && (state.hasCredentials === true || state.configured === true)),
      account: String(state.account?.email || state.account?.displayName || ''),
      connectionId: String(state.connectionId || ''),
      authType: String(state.authType || item?.setup?.authType || ''),
      permissions: (Array.isArray(item?.ui?.permissions) ? item.ui.permissions : [])
        .map((p) => String(p?.label || '')).filter(Boolean),
      toolCount: toolDisplay.unlockable.length,
      tools: toolDisplay.unlockable,
      unavailableTools: toolDisplay.unavailable,
    });
  }
  const importedMcpIds = new Set();
  for (const plugin of Array.isArray(imported) ? imported : []) {
    if (!plugin?.id) continue;
    for (const server of plugin.mcpServers || []) if (server?.id) importedMcpIds.add(String(server.id));
    const skills = Array.isArray(plugin.skills) ? plugin.skills.length : 0;
    const servers = plugin.mcpServers || [];
    const mcpEnabled = servers.some((s) => s?.enabled);
    // activation 'pending' = imported but the user hasn't turned it on yet (not a problem).
    // Legacy imports have no activation field and count as turned on.
    const mcpOn = servers.some((s) => s?.enabled || s?.activation === 'active' || (s && s.activation === undefined));
    const needsSecret = Array.isArray(plugin.requiredEnv) && plugin.requiredEnv.length > 0 && mcpOn && !mcpEnabled
      && servers.length > 0;
    const parts = [];
    if (skills) parts.push(`${skills} skill${skills === 1 ? '' : 's'}`);
    if (servers.length) parts.push(needsSecret ? 'MCP needs a token' : mcpOn ? 'MCP on' : 'MCP off');
    if ((plugin.hooks || []).length) parts.push(plugin.hooksApproved ? 'hooks on' : 'hooks off');
    rows.push({
      key: `imported:${plugin.id}`,
      kind: 'imported',
      id: String(plugin.id),
      name: `${plugin.name || plugin.id}${connectorIds.has(String(plugin.id)) ? ' (imported)' : ''}`,
      desc: `Imported from ${FORMAT_LABELS[plugin.format] || plugin.format || 'plugin'}${parts.length ? ` · ${parts.join(' · ')}` : ''}`,
      color: '#8a8f98',
      connected: true,
      needsAttention: needsSecret,
      requiredEnv: Array.isArray(plugin.requiredEnv) ? plugin.requiredEnv.map(String) : [],
      mcpCount: servers.length,
      mcpOn,
      toolCount: 0,
      permissions: [],
    });
  }
  for (const server of Array.isArray(mcpServers) ? mcpServers : []) {
    if (!server?.id || importedMcpIds.has(String(server.id)) || hostedServerIds.has(String(server.id))) continue;
    const status = String(server.status || 'disconnected');
    rows.push({
      key: `mcp:${server.id}`,
      kind: 'mcp',
      id: String(server.id),
      name: String(server.name || server.id),
      desc: String(server.description || (status === 'connected'
        ? `MCP server · ${Number(server.toolCount || 0)} tools`
        : `MCP server · ${status}${server.needsOAuth ? ' · sign-in needed' : ''}`)),
      color: '#8a8f98',
      connected: status === 'connected',
      needsAttention: status === 'error' || !!server.needsOAuth,
      toolCount: Number(server.toolCount || 0),
      error: String(server.error || ''),
      permissions: [],
    });
  }
  rows.sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.key, b.key));
  return rows;
}

const LETTER_BUCKETS = Object.freeze(['A–C', 'D–F', 'G–I', 'J–L', 'M–O', 'P–R', 'S–U', 'V–X', 'Y–Z']);

/** A–C, D–F, … bucket for a name; '#' for names not starting with a letter. Exported for tests. */
export function letterBucket(name) {
  const first = String(name || '').trim().charAt(0).toUpperCase();
  const code = first.charCodeAt(0) - 65;
  if (!(code >= 0 && code < 26)) return '#';
  return LETTER_BUCKETS[Math.min(Math.floor(code / 3), LETTER_BUCKETS.length - 1)];
}

/** Split sorted rows into { installed, available } and bucket the available ones. Exported for tests. */
export function groupPluginRows(rows = []) {
  // A plugin whose login expired stays with the installed ones so it is easy to spot and reconnect.
  const isInstalled = (row) => row.connected || row.installed || row.reauthRequired === true;
  const installed = rows.filter(isInstalled);
  const groups = [];
  for (const row of rows) {
    if (isInstalled(row)) continue;
    const label = letterBucket(row.name);
    let group = groups[groups.length - 1];
    if (!group || group.label !== label) { group = { label, rows: [] }; groups.push(group); }
    group.rows.push(row);
  }
  // '#' sorts first by collation; show it last like a phone contact list.
  groups.sort((a, b) => (a.label === '#') - (b.label === '#'));
  return { installed, groups };
}

function logoMarkup(row, size = 44) {
  const url = getConnectorLogoUrl(row.id);
  const color = safeColor(row.color);
  const inner = url
    ? `<span class="pm-plugin-logo-mark" style="--pm-plugin-logo-url:url('${escapeHtml(url)}');--pm-plugin-logo-color:${color}${colorLogoStyle(row.id)}"></span>`
    : `<span class="pm-plugin-logo-text" style="color:${color}">${escapeHtml(monogram(row.name))}</span>`;
  return `<span class="pm-plugin-logo" style="width:${size}px;height:${size}px">${inner}</span>`;
}

function trailingMarkup(row) {
  if (row.needsAttention) return `<span class="pm-plugin-trail warn" aria-label="Needs attention">!</span>`;
  if (row.connected) return `<span class="pm-plugin-trail" aria-label="Installed">${ICONS.dots}</span>`;
  return `<span class="pm-plugin-trail" aria-label="Connect">${ICONS.plus}</span>`;
}

function rowMarkup(row, index) {
  return `
    <button class="pm-plugin-row" type="button" data-plugin-index="${index}">
      ${logoMarkup(row)}
      <span class="pm-plugin-row-text">
        <strong>${escapeHtml(row.name)}</strong>
        <em>${escapeHtml(row.desc || '')}</em>
      </span>
      ${trailingMarkup(row)}
    </button>`;
}

function askPromInChat(navigate, message) {
  try { navigate?.('#mobile/chat'); } catch {}
  const started = Date.now();
  const trySend = () => {
    if (typeof window.__pmMobileSendMessage === 'function') {
      window.__pmMobileSendMessage(message);
      return;
    }
    if (Date.now() - started < 4000) setTimeout(trySend, 150);
    else pmToast('Open chat and ask Prom to connect it.', 'info');
  };
  setTimeout(trySend, 200);
}

function connectMessage(row) {
  if (row.kind === 'imported') {
    return row.requiredEnv?.length
      ? `Finish setting up the imported ${row.name} plugin: ask me for ${row.requiredEnv.join(', ')} through a secure field, then enable its MCP server and verify it.`
      : `Check the imported ${row.name} plugin and make sure everything in it is working.`;
  }
  if (row.kind === 'mcp') return `Connect the ${row.name} MCP server and verify its tools work.`;
  if (row.reauthRequired) return `Reconnect my ${row.name} plugin: its saved login expired or was revoked. Handle the sign-in on the PC and verify it works.`;
  if (row.connected) return `Verify my ${row.name} connection and show me what it can do.`;
  return `Connect my ${row.name} plugin. Handle the sign-in on the PC and verify it works.`;
}

/**
 * One-tap connect for hosted MCP servers (OAuth + dynamic client
 * registration). The gateway returns the provider's consent URL; its redirect
 * lands on the gateway's public URL, so the phone can finish consent itself.
 */
async function startHostedConnect(row, onChanged) {
  // Open a window synchronously inside the tap so iOS does not block it, then
  // point it at the consent URL once the gateway answers.
  const popup = window.open('', '_blank');
  let result;
  try {
    result = await mobileGatewayFetch(`/api/mcp/hosted/${encodeURIComponent(row.id)}/connect`, {
      method: 'POST',
      body: JSON.stringify({ callback: 'public' }),
      timeoutMs: 20000,
    });
  } catch (err) {
    try { popup?.close(); } catch {}
    throw err;
  }
  if (!result?.success || !result.authorizeUrl) {
    try { popup?.close(); } catch {}
    throw new Error(result?.error || 'no consent URL returned');
  }
  if (result.callback === 'loopback') {
    // This provider only accepts a loopback callback, so consent opened in
    // the PC's browser; a phone tab could never complete it.
    try { popup?.close(); } catch {}
    pmToast(`${row.name} opened its sign-in on your PC. Tap Allow there.`, 'info');
  } else {
    if (popup && !popup.closed) popup.location.href = result.authorizeUrl;
    else window.location.href = result.authorizeUrl;
    pmToast(`Tap Allow on ${row.name}, then come back here.`, 'info');
  }
  const serverId = result.serverId || row.serverId;
  const started = Date.now();
  const poll = async () => {
    if (Date.now() - started > 5 * 60 * 1000) return;
    try {
      const status = await mobileGatewayFetch(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/status`);
      if (status?.status === 'connected') { pmToast(`${row.name} connected`, 'success'); onChanged?.(); return; }
      if (status?.status === 'error') { pmToast(`${row.name}: ${status.error || 'sign-in failed'}`, 'error'); return; }
    } catch {}
    setTimeout(poll, 2000);
  };
  setTimeout(poll, 2000);
}

/**
 * Disconnect a plugin in place (no chat round-trip). Hosted MCP servers are
 * fully removed (OAuth grant + config) so they go back to Available and can be
 * re-connected with one tap.
 */
export async function disconnectPlugin(row) {
  const post = (url, body) => mobileGatewayFetch(url, { method: 'POST', body: JSON.stringify(body || {}), timeoutMs: 20000 });
  if (row.kind === 'hosted' || row.kind === 'mcp') {
    const serverId = row.kind === 'hosted' ? (row.serverId || `hosted-${row.id}`) : row.id;
    const enc = encodeURIComponent(serverId);
    await post(`/api/mcp/servers/${enc}/oauth/clear`).catch(() => null);
    await post(`/api/mcp/servers/${enc}/disconnect`).catch(() => null);
    if (row.kind === 'hosted') await mobileGatewayFetch(`/api/mcp/servers/${enc}`, { method: 'DELETE' }).catch(() => null);
    return;
  }
  if (row.kind === 'imported') {
    const out = await post('/api/plugins/import/uninstall', { id: row.id });
    if (out?.success === false) throw new Error(out.error || 'uninstall failed');
    return;
  }
  if (row.connectionId) {
    await postJsonConsent((p, o = {}) => mobileGatewayFetch(p, { ...o, timeoutMs: 20000 }), `/api/connections-v2/${encodeURIComponent(row.connectionId)}/disconnect`, {}, 'Disconnect account and clear its local credential').catch((e) => { if (/OWNER_CONSENT_/.test(String(e?.message || e))) throw e; return null; });
  }
  const out = await postJsonConsent((p, o = {}) => mobileGatewayFetch(p, { ...o, timeoutMs: 20000 }), '/api/connections/disconnect', { id: row.id }, 'Disconnect connector access and clear its local credential');
  if (out?.success === false || out?.error) throw new Error(out.error || 'disconnect failed');
}

function openSheet(page, row, navigate, onChanged) {
  document.querySelectorAll('.pm-plugin-sheet-backdrop').forEach((el) => el.remove());
  const status = row.reauthRequired
    ? 'Reconnect needed'
    : row.warning || (row.needsAttention
    ? (row.kind === 'imported' ? 'Needs setup' : 'Needs attention')
    : row.connected ? (row.kind === 'imported' ? 'Installed' : 'Connected') : 'Not connected');
  const details = [
    row.account ? `<div class="pm-plugin-sheet-meta"><span>Account</span><b>${escapeHtml(row.account)}</b></div>` : '',
    row.toolCount || (row.kind === 'connector' && row.connected) ? `<div class="pm-plugin-sheet-meta"><span>${row.connected ? 'Tools enabled' : 'After setup'}</span><b>${row.toolCount}</b></div>` : '',
    ...(row.unavailableTools || []).map(({ tool, reason }) => `<div class="pm-plugin-sheet-meta" data-connector-unavailable-tool="${escapeHtml(tool)}"><span>Not available</span><b>${escapeHtml(tool)}: ${escapeHtml(reason)}</b></div>`),
    row.error ? `<div class="pm-plugin-sheet-meta"><span>Error</span><b>${escapeHtml(row.error.slice(0, 160))}</b></div>` : '',
  ].join('');
  const perms = row.permissions?.length
    ? `<div class="pm-plugin-sheet-section">Can do</div><ul class="pm-plugin-sheet-perms">${row.permissions.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`
    : '';
  const isOn = row.connected && (!row.needsAttention || row.kind === 'connector');
  const canDisconnect = row.connected || row.needsAttention || (row.kind === 'hosted' && row.installed);
  // Connected plugins get a real Disconnect instead of a chat hand-off.
  const primary = isOn
    ? (row.kind === 'imported' ? 'Uninstall' : 'Disconnect')
    : row.reauthRequired ? `Reconnect ${row.name}`
    : (row.kind === 'imported' ? 'Finish setup' : `Connect ${row.name}`);
  const primaryIsDisconnect = isOn;
  const wrap = document.createElement('div');
  wrap.className = 'pm-plugin-sheet-backdrop';
  wrap.innerHTML = `
    <div class="pm-plugin-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(row.name)}">
      <button class="pm-plugin-sheet-close" type="button" aria-label="Close">${ICONS.x}</button>
      <div class="pm-plugin-sheet-head">
        ${logoMarkup(row, 64)}
        <h2>${escapeHtml(row.name)}</h2>
        <span class="pm-plugin-status ${row.connected && !row.needsAttention ? 'ok' : row.needsAttention ? 'warn' : ''}">${escapeHtml(status)}</span>
      </div>
      ${row.desc ? `<p class="pm-plugin-sheet-desc">${escapeHtml(row.desc)}</p>` : ''}
      ${details}
      ${(isOn || row.reauthRequired) && row.kind === 'connector' ? '<div data-plugin-accounts></div>' : ''}
      ${perms}
      ${row.kind === 'imported' && row.mcpCount ? `<button class="pm-plugin-sheet-primary" type="button" data-plugin-mcp-toggle>${row.mcpOn ? 'Turn MCP server off' : 'Turn MCP server on'}</button>` : ''}
      ${isOn ? '<button class="pm-plugin-sheet-primary" type="button" data-plugin-verify>Ask Prom to verify</button>' : ''}
      <button class="${primaryIsDisconnect ? 'pm-plugin-sheet-danger' : 'pm-plugin-sheet-primary'}" type="button" data-plugin-primary>${escapeHtml(primary)}</button>
      ${!primaryIsDisconnect && canDisconnect ? `<button class="pm-plugin-sheet-danger" type="button" data-plugin-disconnect>${row.kind === 'imported' ? 'Uninstall' : 'Disconnect'}</button>` : ''}
      <p class="pm-plugin-sheet-note">${isOn
        ? (row.kind === 'imported' ? 'Removes the imported skills, MCP servers and hooks.' : `Removes Prometheus's access to ${escapeHtml(row.name)}. You can connect again any time.`)
        : row.reauthRequired
          ? `${escapeHtml(row.name)}'s saved login expired or was revoked, so its tools are off until you sign in again. Reconnect to open its sign-in or credential form.`
        : row.oneTap
          ? `Opens ${escapeHtml(row.name)}'s sign-in page. Tap Allow and you're done. No tokens to paste.`
          : 'Connect opens this plugin’s setup. Your keys stay out of chat. You can ask Prom to verify afterward.'}</p>
    </div>`;
  const close = () => wrap.remove();
  wrap.querySelector('[data-plugin-verify]')?.addEventListener('click', () => {
    close(); askPromInChat(navigate, `I connected the ${row.name} plugin (${row.kind}:${row.id}). Please verify its connection and available features using safe, read-only checks. Do not post, send, or spend.`);
  });
  wrap.addEventListener('click', (event) => { if (event.target === wrap) close(); });
  wrap.querySelector('.pm-plugin-sheet-close')?.addEventListener('click', close);
  wrap.querySelector('[data-plugin-mcp-toggle]')?.addEventListener('click', async (event) => {
    const turnOn = !row.mcpOn;
    if (turnOn && !window.confirm(`Turning on ${row.name}'s MCP server runs third-party code on your computer (or sends requests to its server). Turn it on?`)) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const out = await importPost(`/api/plugins/import/${turnOn ? 'activate_mcp' : 'deactivate_mcp'}`, { id: row.id });
      pmToast(out?.result || (turnOn ? 'MCP server on' : 'MCP server off'), 'success');
      close();
      onChanged?.();
    } catch (err) {
      button.disabled = false;
      pmToast(`Failed: ${err?.message || err}`, 'error');
    }
  });
  const runDisconnect = async (button) => {
    const label = row.kind === 'imported' ? 'Uninstall' : 'Disconnect';
    if (!window.confirm(`${label} ${row.name}?`)) return;
    button.disabled = true;
    button.textContent = row.kind === 'imported' ? 'Uninstalling…' : 'Disconnecting…';
    try {
      await disconnectPlugin(row);
      pmToast(`${row.name} ${row.kind === 'imported' ? 'uninstalled' : 'disconnected'}`, 'success');
      close();
      onChanged?.();
    } catch (err) {
      button.disabled = false;
      button.textContent = label;
      pmToast(`${label} failed: ${err?.message || err}`, 'error');
    }
  };
  wrap.querySelector('[data-plugin-disconnect]')?.addEventListener('click', (event) => runDisconnect(event.currentTarget));
  wrap.querySelector('[data-plugin-primary]')?.addEventListener('click', async (event) => {
    if (primaryIsDisconnect) { await runDisconnect(event.currentTarget); return; }
    if (row.oneTap && !row.connected) {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = 'Opening sign-in…';
      try {
        await startHostedConnect(row, onChanged);
        close();
      } catch (err) {
        button.disabled = false;
        button.textContent = primary;
        pmToast(`Could not start sign-in: ${err?.message || err}`, 'error');
      }
      return;
    }
    close();
    await openConnectFlow(mobileGatewayFetch, { serviceId: row.id, kind: row.kind === 'mcp' ? 'mcp_preset' : ['connector', 'provider', 'integration'].includes(row.kind) ? row.kind : undefined }, { onChanged, onVerify: message => askPromInChat(navigate, message) });
  });
  // Multi-account: current account first, then extra accounts and "Add another account".
  const accountsHost = wrap.querySelector('[data-plugin-accounts]');
  if (accountsHost) {
    mountConnectorAccounts(accountsHost, {
      fetchJson: mobileGatewayFetch, connectorId: row.id, name: row.name, connected: !!row.connected, accountLabel: row.account,
      startConnect: () => openConnectFlow(mobileGatewayFetch, { serviceId: row.id, kind: 'connector' }, { onChanged, onVerify: message => { close(); askPromInChat(navigate, message); } }),
      onVerify: (message) => { close(); askPromInChat(navigate, message); },
    });
  }
  // On <body>, not the page: a transformed page ancestor would pin a fixed
  // overlay to the page box instead of the viewport.
  document.body.appendChild(wrap);
  const onRoute = () => { close(); window.removeEventListener('hashchange', onRoute); window.removeEventListener('popstate', onRoute); };
  window.addEventListener('hashchange', onRoute);
  window.addEventListener('popstate', onRoute);
}

async function importPost(url, body) {
  const out = await mobileGatewayFetch(url, { method: 'POST', body: JSON.stringify(body || {}), timeoutMs: 120000 });
  if (out?.success === false) throw new Error(out.result || out.error || 'request failed');
  return out;
}

/**
 * Browse the Claude official + OpenAI official plugin catalogs and import from
 * the phone. Imported MCP servers and hooks still start off.
 */
function openImportCatalogSheet(onChanged) {
  document.querySelectorAll('.pm-plugin-sheet-backdrop').forEach((el) => el.remove());
  const wrap = document.createElement('div');
  wrap.className = 'pm-plugin-sheet-backdrop pm-import-backdrop';
  wrap.innerHTML = `
    <div class="pm-plugin-sheet pm-import-sheet" role="dialog" aria-modal="true" aria-label="Import from other agents">
      <button class="pm-plugin-sheet-close" type="button" aria-label="Close">${ICONS.x}</button>
      <h2 class="pm-import-title">Import plugins</h2>
      <div class="pm-import-sources" role="group" aria-label="Plugin catalog">
        <button type="button" data-catalog="claude-official" aria-pressed="true">Claude</button>
        <button type="button" data-catalog="openai-official" aria-pressed="false">Codex</button>
        <button type="button" data-catalog="codex-personal" aria-pressed="false">Codex personal</button>
      </div>
      <input class="pm-import-search" type="search" aria-label="Search selected catalog" placeholder="Search Claude" autocomplete="off"/>
      <div class="pm-import-list"><p class="pm-plugins-empty">Loading catalogs…</p></div>
    </div>`;
  const close = () => wrap.remove();
  const list = wrap.querySelector('.pm-import-list');
  const search = wrap.querySelector('.pm-import-search');
  let entries = [];
  let catalog = 'claude-official';
  let generation = 0;
  let timer = null;
  const paint = (head) => {
    list.innerHTML = `${head ? `<p class="pm-import-head">${escapeHtml(head)}</p>` : ''}${entries.length ? entries.map((e, i) => `
      <div class="pm-import-row">
        <div class="pm-import-row-text"><strong>${escapeHtml(e.name)}</strong><small>${escapeHtml(e.description || e.category || '')}</small></div>
        ${e.imported ? '<span class="pm-import-done">Added</span>' : e.installable ? `<button type="button" class="pm-import-btn" data-import-index="${i}">Import</button>` : '<span class="pm-import-done">Can\'t run here</span>'}
      </div>`).join('') : '<p class="pm-plugins-empty">No matches.</p>'}`;
  };
  const load = async () => {
    const request = ++generation;
    entries = [];
    list.scrollTop = 0;
    list.innerHTML = '<p class="pm-plugins-empty">Loading…</p>';
    try {
      const out = await importPost('/api/plugins/import/catalog', { catalog, query: search.value || '', limit: 60 });
      if (request !== generation || !wrap.isConnected) return;
      entries = out?.data?.entries || [];
      paint('');
    } catch (err) {
      if (request !== generation || !wrap.isConnected) return;
      list.innerHTML = `<p class="pm-plugins-empty">Could not load catalog: ${escapeHtml(err?.message || String(err))}</p>`;
    }
  };
  search.addEventListener('input', () => { ++generation; clearTimeout(timer); timer = setTimeout(load, 200); });
  wrap.querySelector('.pm-import-sources').addEventListener('click', (event) => {
    const source = event.target.closest('[data-catalog]');
    if (!source || catalog === source.dataset.catalog) return;
    catalog = source.dataset.catalog;
    for (const b of wrap.querySelectorAll('[data-catalog]')) b.setAttribute('aria-pressed', String(b === source));
    search.placeholder = `Search ${source.textContent}`;
    clearTimeout(timer);
    load();
  });
  wrap.addEventListener('click', async (event) => {
    if (event.target === wrap || event.target?.closest?.('.pm-plugin-sheet-close')) { close(); return; }
    const btn = event.target?.closest?.('[data-import-index]');
    if (!btn) return;
    const entry = entries[Number(btn.getAttribute('data-import-index'))];
    if (!entry) return;
    btn.disabled = true;
    btn.textContent = 'Importing…';
    try {
      const out = await importPost('/api/plugins/import/install', { entry: entry.id });
      pmToast(String(out?.result || `${entry.name} imported`).split('\n')[0], 'success');
      entry.imported = true;
      paint(list.querySelector('.pm-import-head')?.textContent || '');
      onChanged?.();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Import';
      pmToast(`Import failed: ${err?.message || err}`, 'error');
    }
  });
  document.body.appendChild(wrap);
  const onRoute = () => { close(); window.removeEventListener('hashchange', onRoute); };
  window.addEventListener('hashchange', onRoute);
  load();
}

function footerMarkup() {
  return `
    <div class="pm-plugins-section-title">More</div>
    <div class="pm-plugins-footer">
      <button class="pm-plugin-row compact" type="button" data-plugins-import-catalog>
        <span class="pm-plugin-logo small">${ICONS.refresh}</span>
        <span class="pm-plugin-row-text"><strong>Import plugins</strong></span><span class="pm-plugin-trail">${ICONS.chev}</span>
      </button>
      <button class="pm-plugin-row compact" type="button" data-route="#mobile/creative">
        <span class="pm-plugin-logo small">${ICONS.video}</span>
        <span class="pm-plugin-row-text"><strong>Creative</strong></span><span class="pm-plugin-trail">${ICONS.chev}</span>
      </button>
      <button class="pm-plugin-row compact" type="button" data-route="#mobile/more/audit">
        <span class="pm-plugin-logo small">${ICONS.clipboard}</span>
        <span class="pm-plugin-row-text"><strong>Audit</strong></span><span class="pm-plugin-trail">${ICONS.chev}</span>
      </button>
      <button class="pm-plugin-row compact" type="button" data-route="#mobile/more/memory">
        <span class="pm-plugin-logo small">${ICONS.brain}</span>
        <span class="pm-plugin-row-text"><strong>Memory</strong></span><span class="pm-plugin-trail">${ICONS.chev}</span>
      </button>
      <button class="pm-plugin-row compact" type="button" data-plugins-reload>
        <span class="pm-plugin-logo small">${ICONS.refresh}</span>
        <span class="pm-plugin-row-text"><strong>Reload latest assets</strong></span>
      </button>
    </div>`;
}

export async function renderMobilePluginsPage(page, { navigate } = {}) {
  ensureMobileStyleOwner('plugins');
  page.innerHTML = `
    ${renderMobileHeader({ title: 'Plugins', online: true, showModelBadge: false })}
    <div class="pm-body pm-plugins-page" id="pm-plugins-body">
      <div class="pm-plugins-loading">Loading plugins…</div>
    </div>
    <div class="pm-plugins-search">
      <span class="pm-plugins-search-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.5" y2="16.5"/></svg></span>
      <input id="pm-plugins-search-input" type="search" placeholder="Search plugins" autocomplete="off" enterkeyhint="search" aria-label="Search plugins">
    </div>`;
  wireHeaderActions(page, {});
  const body = page.querySelector('#pm-plugins-body');
  const search = page.querySelector('#pm-plugins-search-input');
  let rows = [];
  let query = '';

  const paint = () => {
    const q = query.trim().toLowerCase();
    const visible = q
      ? rows.filter((row) => `${row.name} ${row.desc} ${row.category || ''} ${row.id}`.toLowerCase().includes(q))
      : rows;
    const grouped = groupPluginRows(rows);
    const installed = grouped.installed;
    const installedIcons = installed.slice(0, INSTALLED_ICON_LIMIT).map((row) => `
      <button class="pm-plugin-installed-icon" type="button" data-plugin-index="${rows.indexOf(row)}" aria-label="${escapeHtml(row.name)}">${logoMarkup(row, 52)}</button>`).join('');
    const extra = installed.length - INSTALLED_ICON_LIMIT;
    const listHtml = q
      ? `<div class="pm-plugins-section-title">Results <span class="pm-plugins-count">${visible.length}</span></div>
        <div class="pm-plugins-list">${visible.length ? visible.map((row) => rowMarkup(row, rows.indexOf(row))).join('') : '<p class="pm-plugins-empty">No plugins match.</p>'}</div>`
      : `${grouped.installed.length ? `
        <div class="pm-plugins-section-title" id="pm-plugins-installed-list">Installed <span class="pm-plugins-count">${grouped.installed.length}</span></div>
        <div class="pm-plugins-list pm-plugins-group">${grouped.installed.map((row) => rowMarkup(row, rows.indexOf(row))).join('')}</div>` : ''}
        <div class="pm-plugins-section-title">Available <span class="pm-plugins-count">${rows.length - grouped.installed.length}</span></div>
        ${grouped.groups.map((group) => `
          <div class="pm-plugins-letter">${escapeHtml(group.label)}</div>
          <div class="pm-plugins-list pm-plugins-group">${group.rows.map((row) => rowMarkup(row, rows.indexOf(row))).join('')}</div>`).join('')}`;
    body.innerHTML = `
      ${!q && installed.length ? `
        <div class="pm-plugins-installed">${installedIcons}${extra > 0 ? `<button class="pm-plugin-installed-more" type="button" data-plugins-show-installed>+${extra}</button>` : ''}</div>` : ''}
      ${listHtml}
      ${q ? '' : footerMarkup()}
      <div class="pm-plugins-bottom-space"></div>`;
  };

  body.addEventListener('click', (event) => {
    const route = event.target?.closest?.('[data-route]');
    if (route) { navigate?.(route.getAttribute('data-route')); return; }
    if (event.target?.closest?.('[data-plugins-reload]')) {
      pmToast('Refreshing assets…', 'info');
      Promise.resolve(window.pmPurgeCaches?.()).catch(() => window.location.reload());
      return;
    }
    if (event.target?.closest?.('[data-plugins-import-catalog]')) { openImportCatalogSheet(load); return; }
    if (event.target?.closest?.('[data-plugins-show-installed]')) {
      query = '';
      if (search) search.value = '';
      body.querySelector('#pm-plugins-installed-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const hit = event.target?.closest?.('[data-plugin-index]');
    if (!hit) return;
    const row = rows[Number(hit.getAttribute('data-plugin-index'))];
    if (row) openSheet(page, row, navigate, load);
  });
  search?.addEventListener('input', () => { query = search.value || ''; paint(); });

  async function load() {
    const [catalog, mcp, imports, hosted] = await Promise.allSettled([
      mobileGatewayFetch('/api/extensions/catalog?kind=connector'),
      mobileGatewayFetch('/api/mcp/servers'),
      mobileGatewayFetch('/api/plugins/import/scan', { timeoutMs: 20000 }),
      mobileGatewayFetch('/api/mcp/hosted-catalog'),
    ]);
    if (!page.isConnected && page.parentNode === null) return;
    if (catalog.status === 'rejected' && mcp.status === 'rejected') {
      body.innerHTML = `<p class="pm-plugins-empty">Could not load plugins: ${escapeHtml(catalog.reason?.message || 'gateway unavailable')}</p>`;
      return;
    }
    rows = buildPluginRows({
      connectors: catalog.status === 'fulfilled' ? catalog.value?.items : [],
      mcpServers: mcp.status === 'fulfilled' ? mcp.value?.servers : [],
      imported: imports.status === 'fulfilled' ? imports.value?.imported : [],
      hosted: hosted.status === 'fulfilled' ? hosted.value?.items : [],
    });
    paint();
  }
  await load();
}
