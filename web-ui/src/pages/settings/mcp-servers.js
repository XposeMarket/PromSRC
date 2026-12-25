// MCP servers and presets.
import { api } from '../../api.js';
import { escHtml } from '../../utils.js';
import { renderSettingsIconButton } from './settings-icons.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _markSettingsCacheBusted, _withSettingsCache } from './settings-cache.js';
import { setIntegTab, showIntegMsg } from './integrations.js';

// --- MCP ---------------------------------------------------------------------

let _mcpEditingId = null;

let MCP_PRESETS = null;

async function loadMCPPresetCatalog() {
  if (MCP_PRESETS) return MCP_PRESETS;
  const result = await api('/api/extensions/mcp-presets');
  MCP_PRESETS = Object.fromEntries((result?.presets || []).map((preset) => [preset.id, preset]));
  return MCP_PRESETS;
}

export async function loadMCPServers() {
  renderMCPPresetCatalog().catch(() => {});
  const el = document.getElementById('mcp-server-list');
  if (!el) return;
  const cached = _withSettingsCache({
    key: 'settings-mcp',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.integrationsMcp,
    fetcher: () => api('/api/mcp/servers'),
  });
  const applyServers = (data = {}) => {
    const servers = data.servers || [];
    if (servers.length === 0) {
      el.innerHTML = '<div style="color:var(--muted);font-style:italic;padding:8px 0">No MCP servers configured yet.<br>Add one above or click a preset on the right.</div>';
      return;
    }
    el.innerHTML = servers.map(s => {
      const statusColor = s.status === 'connected' ? '#22c55e' : s.status === 'error' ? '#ef4444' : s.status === 'connecting' ? '#f59e0b' : '#9ca3af';
      const statusLabel = s.status === 'connected' ? `Connected · ${s.toolCount} tool${s.toolCount !== 1 ? 's' : ''}` : s.status === 'error' ? 'Error' : s.status === 'connecting' ? 'Connecting…' : 'Disconnected';
      const toolTip = s.toolNames?.length ? s.toolNames.join(', ') : '';
      return `<div style="display:flex;align-items:flex-start;gap:8px;padding:8px;border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;margin-bottom:6px;background:${s.enabled ? '#fff' : '#fafafa'}">
        <div style="padding-top:2px">
          <div style="width:8px;height:8px;border-radius:50%;background:${statusColor};flex-shrink:0"></div>
        </div>
        <div style="flex:1;min-width:0">
          <div style="font-weight:600;font-size:12px;color:var(--text)">${escHtml(s.name)} <span style="font-weight:400;color:var(--muted);font-size:11px">(${escHtml(s.id)})</span></div>
          <div style="font-size:11px;color:${statusColor};margin-top:1px" title="${escHtml(toolTip)}">${statusLabel}${s.error ? ` — ${escHtml(s.error.slice(0,60))}` : ''}</div>
          ${toolTip ? `<div style="font-size:10px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escHtml(toolTip)}">${escHtml(toolTip.slice(0,80))}${toolTip.length>80?'…':''}</div>` : ''}
        </div>
        <div style="display:flex;gap:4px;flex-shrink:0">
          ${s.status === 'connected'
            ? `<button onclick="disconnectMCPServer('${s.id}')" style="padding:3px 8px;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);border-radius:5px;background:transparent;font-size:10px;cursor:pointer;color:var(--text)">Disconnect</button>`
            : `<button onclick="connectMCPServer('${s.id}')" style="padding:3px 8px;border:1px solid var(--brand);border-radius:5px;background:transparent;color:var(--brand);font-size:10px;font-weight:600;cursor:pointer">Connect</button>`
          }
          ${renderSettingsIconButton('pencil', 'Edit', `onclick="editMCPServer('${s.id}')"`)}
          ${renderSettingsIconButton('trash', 'Delete', `onclick="deleteMCPServer('${s.id}')"`, 'is-danger')}
        </div>
      </div>`;
    }).join('');
  };
  if (cached.value) {
    applyServers(cached.value);
    if (!cached.refreshPromise) return;
    cached.refreshPromise.then((fresh) => {
      if (fresh) applyServers(fresh);
    }).catch((e) => {
      console.warn('loadMCPServers refresh failed:', e);
    });
    return;
  }
  try {
    const data = await cached.refreshPromise;
    if (data) applyServers(data);
  } catch(e) {
    el.innerHTML = `<div style="color:#ef4444">Failed to load: ${escHtml(e.message)}</div>`;
  }
}

async function renderMCPPresetCatalog() {
  const grid = document.getElementById('mcp-preset-grid');
  if (!grid) return;
  const presets = Object.values(await loadMCPPresetCatalog());
  grid.innerHTML = presets.map((preset) => `<button onclick="prefillMCPServer(${JSON.stringify(String(preset.id)).replace(/</g, '\\u003c')})" style="text-align:left;padding:7px 9px;border:1px solid var(--line);border-radius:7px;background:transparent;cursor:pointer;font-size:11px"><div style="font-weight:600;color:var(--text)">${escHtml(String(preset.name || preset.id))}</div><div style="color:var(--muted)">${escHtml(String(preset.transport || 'MCP'))}${preset.credentialFields?.length ? ` · ${preset.credentialFields.length} credential field(s)` : ''}</div></button>`).join('') || '<div style="color:var(--muted)">No presets registered.</div>';
}

function showMCPAddForm(editData) {
  _mcpEditingId = editData?.id || null;
  document.getElementById('mcp-add-form').style.display = 'block';
  document.getElementById('mcp-form-title').textContent = _mcpEditingId ? 'Edit MCP Server' : 'Add MCP Server';
  document.getElementById('mcp-form-msg').textContent = '';
  document.getElementById('mcp-f-timeout').value = editData?.toolTimeoutSec ?? 120;
  document.getElementById('mcp-f-startup').value = editData?.startupTimeoutSec ?? 60;

  if (editData) {
    const v = (id, val) => { const el = document.getElementById(id); if (el && val !== undefined) el.value = val; };
    v('mcp-f-id', editData.id); v('mcp-f-name', editData.name);
    document.getElementById('mcp-f-transport').value = editData.transport || 'stdio';
    onMCPTransportChange();
    v('mcp-f-command', editData.command || '');
    v('mcp-f-args', (editData.args || []).join('\n'));
    v('mcp-f-env', Object.entries(editData.env || {}).map(([k,v]) => `${k}=${v}`).join('\n'));
    v('mcp-f-url', editData.url || '');
    v('mcp-f-headers', Object.entries(editData.headers || {}).map(([k,v]) => `${k}: ${v}`).join('\n'));
    const cb = document.getElementById('mcp-f-enabled');
    if (cb) cb.checked = editData.enabled !== false;
  } else {
    ['mcp-f-id','mcp-f-name','mcp-f-command','mcp-f-args','mcp-f-env','mcp-f-url','mcp-f-headers'].forEach(id => {
      const el = document.getElementById(id); if (el) el.value = '';
    });
    document.getElementById('mcp-f-transport').value = 'stdio';
    onMCPTransportChange();
    const cb = document.getElementById('mcp-f-enabled'); if (cb) cb.checked = true;
  }
  document.getElementById('mcp-f-id').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideMCPAddForm() {
  document.getElementById('mcp-add-form').style.display = 'none';
  _mcpEditingId = null;
}

function onMCPTransportChange() {
  const t = document.getElementById('mcp-f-transport')?.value;
  document.getElementById('mcp-stdio-fields').style.display = t === 'stdio' ? 'block' : 'none';
  document.getElementById('mcp-sse-fields').style.display = t === 'sse' ? 'block' : 'none';
}

async function prefillMCPServer(presetKey) {
  const catalog = await loadMCPPresetCatalog();
  const p = catalog[presetKey];
  if (!p) return;
  const built = await api('/api/extensions/mcp-presets/build', { method: 'POST', body: JSON.stringify({ id: presetKey, credentials: {} }) });
  const config = built?.config || {};
  showMCPAddForm();
  const v = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  v('mcp-f-id', presetKey);
  v('mcp-f-name', p.name);
  document.getElementById('mcp-f-transport').value = config.transport || p.transport;
  onMCPTransportChange();
  v('mcp-f-command', config.command || '');
  v('mcp-f-args', Array.isArray(config.args) ? config.args.join('\n') : '');
  v('mcp-f-env', config.env ? Object.entries(config.env).map(([key, value]) => `${key}=${value}`).join('\n') : '');
  v('mcp-f-url', config.url || '');
  setIntegTab('mcp');
}

async function saveMCPServer() {
  const id = document.getElementById('mcp-f-id')?.value?.trim();
  const name = document.getElementById('mcp-f-name')?.value?.trim();
  const transport = document.getElementById('mcp-f-transport')?.value || 'stdio';
  const enabled = document.getElementById('mcp-f-enabled')?.checked ?? true;
  const msgEl = document.getElementById('mcp-form-msg');

  if (!id || !name) { if (msgEl) msgEl.textContent = 'ID and Name are required.'; return; }

  const timeout = document.getElementById('mcp-f-timeout');
  const startup = document.getElementById('mcp-f-startup');
  if (!timeout.reportValidity() || !startup.reportValidity()) return;
  const cfg = { id, name, transport, enabled, toolTimeoutSec: timeout.valueAsNumber };
  if (startup.value) cfg.startupTimeoutSec = startup.valueAsNumber;

  if (transport === 'stdio') {
    cfg.command = document.getElementById('mcp-f-command')?.value?.trim() || '';
    const argsRaw = document.getElementById('mcp-f-args')?.value || '';
    cfg.args = argsRaw.split('\n').map(s => s.trim()).filter(Boolean);
    const envRaw = document.getElementById('mcp-f-env')?.value || '';
    cfg.env = {};
    envRaw.split('\n').map(l => l.trim()).filter(Boolean).forEach(line => {
      const eq = line.indexOf('='); if (eq > 0) cfg.env[line.slice(0,eq).trim()] = line.slice(eq+1);
    });
  } else {
    cfg.url = document.getElementById('mcp-f-url')?.value?.trim() || '';
    const headersEl = document.getElementById('mcp-f-headers');
    const headersRaw = headersEl?.value || '';
    console.log('[MCP Debug] Headers textarea element:', { exists: !!headersEl, visible: headersEl?.offsetParent !== null, value: headersRaw });
    cfg.headers = {};
    headersRaw.split('\n').map(l => l.trim()).filter(Boolean).forEach(line => {
      const colon = line.indexOf(':'); if (colon > 0) cfg.headers[line.slice(0,colon).trim()] = line.slice(colon+1).trim();
    });
    console.log('[MCP Debug] Parsed headers:', cfg.headers);
  }

  try {
    // Debug: log what we're about to send
    console.log('[MCP Debug] Saving config:', { id, name, transport, enabled,
      url: cfg.url,
      headersCount: Object.keys(cfg.headers || {}).length,
      headers: cfg.headers ? Object.keys(cfg.headers) : 'none' });

    const r = await api('/api/mcp/servers', { method: 'POST', body: JSON.stringify(cfg) });
    if (r.success) {
      if (msgEl) msgEl.textContent = '? Saved';
      _markSettingsCacheBusted('settings-mcp');
      setTimeout(() => hideMCPAddForm(), 600);
      await loadMCPServers();
      // Auto-connect if enabled
      if (enabled) connectMCPServer(id);
    } else {
      if (msgEl) msgEl.textContent = 'Error: ' + (r.error || 'Unknown');
    }
  } catch(e) {
    if (msgEl) msgEl.textContent = 'Save failed: ' + e.message;
  }
}

async function editMCPServer(id) {
  try {
    const data = await api('/api/mcp/servers');
    const server = (data.servers || []).find(s => s.id === id);
    if (server) showMCPAddForm(server);
  } catch(e) { console.warn('editMCPServer:', e); }
}

async function deleteMCPServer(id) {
  if (!confirm(`Delete MCP server "${id}"?`)) return;
  try {
    await api(`/api/mcp/servers/${id}`, { method: 'DELETE' });
    _markSettingsCacheBusted('settings-mcp');
    await loadMCPServers();
  } catch(e) { showIntegMsg('Delete failed: ' + e.message, '#991b1b', '#fef2f2'); }
}

async function connectMCPServer(id) {
  showIntegMsg('Connecting to ' + id + '…', '#1e40af', '#eff6ff');
  try {
    const r = await api(`/api/mcp/servers/${id}/connect`, { method: 'POST' });
    if (r.success) {
      _markSettingsCacheBusted('settings-mcp');
      showIntegMsg(`? Connected — ${(r.tools||[]).length} tool(s) available`, '#166534', '#f0fdf4');
    } else {
      showIntegMsg('? Connection failed: ' + (r.error || 'Unknown'), '#991b1b', '#fef2f2');
    }
    _markSettingsCacheBusted('settings-mcp');
    await loadMCPServers();
  } catch(e) {
    showIntegMsg('Connect error: ' + e.message, '#991b1b', '#fef2f2');
    _markSettingsCacheBusted('settings-mcp');
    await loadMCPServers();
  }
}

async function disconnectMCPServer(id) {
  try {
    await api(`/api/mcp/servers/${id}/disconnect`, { method: 'POST' });
    _markSettingsCacheBusted('settings-mcp');
    await loadMCPServers();
    showIntegMsg('Disconnected from ' + id, '#475569', '#f8fafc');
  } catch(e) { showIntegMsg('Disconnect error: ' + e.message, '#991b1b', '#fef2f2'); }
}
window.connectMCPServer = connectMCPServer;
window.deleteMCPServer = deleteMCPServer;
window.disconnectMCPServer = disconnectMCPServer;
window.editMCPServer = editMCPServer;
window.hideMCPAddForm = hideMCPAddForm;
window.loadMCPServers = loadMCPServers;
window.onMCPTransportChange = onMCPTransportChange;
window.prefillMCPServer = prefillMCPServer;
window.saveMCPServer = saveMCPServer;
window.showMCPAddForm = showMCPAddForm;
