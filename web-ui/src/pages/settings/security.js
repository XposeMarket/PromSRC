// Permission mode and saved command permissions.
import { api } from '../../api.js';
import { escHtml, showConfirm } from '../../utils.js';
import { addProcessEntry } from './missions.js';
import { renderSettingsIconButton } from './settings-icons.js';

function renderCommandPermissionGrants(grants) {
  const el = document.getElementById('settings-command-permissions-list');
  if (!el) return;
  const always = (Array.isArray(grants) ? grants : []).filter(g => String(g.scope || '') === 'always' && String(g.toolName || '') === 'run_command');
  if (!always.length) {
    el.innerHTML = '<div style="font-size:12px;color:var(--muted);padding:10px;border:1px dashed var(--line);border-radius:8px">No always-allowed commands yet.</div>';
    return;
  }
  el.innerHTML = always.map((grant) => {
    const created = grant.createdAt ? new Date(grant.createdAt).toLocaleString() : 'unknown';
    const used = grant.lastUsedAt ? new Date(grant.lastUsedAt).toLocaleString() : 'never';
    const command = grant.commandDisplay || grant.actionDisplay || grant.toolName || 'command';
    const cwd = grant.cwdDisplay || grant.targetDisplay || '';
    const boundary = grant.boundaryScope && grant.boundaryScope !== 'workspace' ? String(grant.boundaryScope).replace(/_/g, ' ') : '';
    const externalPaths = Array.isArray(grant.externalPaths) ? grant.externalPaths.filter(Boolean) : [];
    return `<div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;padding:10px;background:var(--panel-2)">
      <div style="display:flex;align-items:flex-start;gap:10px;justify-content:space-between">
        <div style="min-width:0;flex:1">
          <div style="font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--text);overflow-wrap:anywhere">${escHtml(command)}</div>
          <div style="font-size:11px;color:var(--muted);margin-top:5px;overflow-wrap:anywhere">cwd: ${escHtml(cwd || '-')}</div>
          ${boundary ? `<div style="font-size:11px;color:#9a5b00;margin-top:5px;overflow-wrap:anywhere">boundary: ${escHtml(boundary)}${externalPaths.length ? ` · ${escHtml(externalPaths.slice(0, 2).join(', '))}` : ''}</div>` : ''}
          <div style="font-size:10.5px;color:var(--muted);margin-top:4px">created: ${escHtml(created)} · used: ${escHtml(used)} · ${Number(grant.useCount || 0)} use(s)</div>
        </div>
        ${renderSettingsIconButton('trash', 'Remove', `onclick="revokeCommandPermission('${escHtml(grant.id)}')"`, 'is-danger')}
      </div>
    </div>`;
  }).join('');
}

function toggleCommandPermissionList() {
  const details = document.getElementById('settings-command-permissions-details');
  const toggle = document.getElementById('settings-command-permissions-toggle');
  if (!details || !toggle) return;
  const isOpen = !details.hidden;
  details.hidden = isOpen;
  toggle.setAttribute('aria-expanded', String(!isOpen));
  toggle.textContent = isOpen ? 'View commands' : 'Hide commands';
}

export function resetCommandPermissionListVisibility() {
  const details = document.getElementById('settings-command-permissions-details');
  const toggle = document.getElementById('settings-command-permissions-toggle');
  if (!details || !toggle) return;
  details.hidden = true;
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = 'View commands';
}

export async function loadSecuritySettings() {
  const statusEl = document.getElementById('settings-security-status');
  window._settingsSecurityLoadedToUI = false;
  try {
    if (statusEl) statusEl.textContent = 'Loading...';
    const data = await api('/api/settings/security', { timeoutMs: 5000 });
    const mode = (data?.toolPermissionMode ?? data?.terminalPermissionMode) === 'lite' ? 'lite' : 'default';
    const workspaceMode = String(data?.workspaceToolMode ?? data?.workspaceMode ?? 'prometheus').toLowerCase() === 'terminal-first'
      ? 'terminal-first'
      : 'prometheus';
    const defaultEl = document.getElementById('settings-terminal-permission-default');
    const liteEl = document.getElementById('settings-terminal-permission-lite');
    if (defaultEl) defaultEl.checked = mode === 'default';
    if (liteEl) liteEl.checked = mode === 'lite';
    const workspaceToolsEl = document.getElementById('settings-workspace-tools-enabled');
    if (workspaceToolsEl) workspaceToolsEl.checked = workspaceMode !== 'terminal-first';
    const hardEl = document.getElementById('settings-hard-blocked-patterns');
    if (hardEl) hardEl.textContent = (data?.hardBlockedPatterns || []).join(', ') || 'none configured';
    renderCommandPermissionGrants(data?.commandPermissions || []);
    window._settingsSecurityLoadedToUI = true;
    if (statusEl) statusEl.textContent = '';
  } catch (err) {
    window._settingsSecurityLoadedToUI = false;
    console.warn('[settings] Security settings request failed:', err);
    if (statusEl) statusEl.textContent = '';
  }
}

export function getTerminalPermissionModeFromUI() {
  return document.getElementById('settings-terminal-permission-lite')?.checked ? 'lite' : 'default';
}

export function getWorkspaceToolModeFromUI() {
  return document.getElementById('settings-workspace-tools-enabled')?.checked === false
    ? 'terminal-first'
    : 'prometheus';
}

async function saveSecuritySettings({ showStatus = false } = {}) {
  const statusEl = document.getElementById('settings-security-status');
  try {
    if (showStatus && statusEl) statusEl.textContent = 'Saving...';
    const data = await api('/api/settings/security', {
      method: 'POST',
      body: JSON.stringify({
        toolPermissionMode: getTerminalPermissionModeFromUI(),
        workspaceToolMode: getWorkspaceToolModeFromUI(),
      }),
    });
    if (!data?.success) throw new Error(data?.error || 'Failed to save security settings');
    if (showStatus && statusEl) statusEl.textContent = 'Saved.';
    return data;
  } catch (err) {
    if (showStatus && statusEl) statusEl.textContent = `Save failed: ${err.message}`;
    throw err;
  }
}

async function revokeCommandPermission(id) {
  showConfirm(
    'Prometheus will ask again the next time this exact command and cwd are used.',
    async () => {
      try {
        await api(`/api/command-permissions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        addProcessEntry('info', 'Always-allowed command removed.');
        await loadSecuritySettings();
      } catch (err) {
        addProcessEntry('error', `Could not remove command permission: ${err.message}`);
      }
    },
    null,
    { title: 'Remove this always-allowed command?', confirmText: 'Remove', danger: true },
  );
}
  window.loadSecuritySettings = loadSecuritySettings;
window.toggleCommandPermissionList = toggleCommandPermissionList;
window.revokeCommandPermission = revokeCommandPermission;
window.saveSecuritySettings = saveSecuritySettings;
