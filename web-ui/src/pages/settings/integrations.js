// Integrations tab and its messages.
import { loadWebhookSettings } from './webhooks.js';
import { loadMCPServers } from './mcp-servers.js';

// ─── Integrations Tab (Webhooks + MCP) ──────────────────────────

let _integTab = 'webhooks';

export function setIntegTab(tab) {
  if (tab !== 'webhooks' && tab !== 'mcp') tab = 'webhooks';
  _integTab = tab;
  ['webhooks', 'mcp'].forEach(t => {
    const btn = document.getElementById('itab-' + t);
    const panel = document.getElementById('itab-panel-' + t);
    if (btn) {
      btn.classList.toggle('on', t === tab);
      btn.setAttribute('aria-selected', t === tab ? 'true' : 'false');
    }
    if (panel) panel.style.display = t === tab ? 'block' : 'none';
  });
}

export async function loadIntegrationsTab() {
  setIntegTab(_integTab);
  const jobs = [loadWebhookSettings(), loadMCPServers()];
  Promise.allSettled(jobs).catch(() => {});
}

// --- Shared helper ------------------------------------------------------------

export function showIntegMsg(msg, color, bg) {
  let el = document.getElementById('integ-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'integ-toast';
    el.style.cssText = 'position:fixed;bottom:80px;right:24px;z-index:9999;padding:10px 16px;border-radius:10px;font-size:12px;font-weight:600;max-width:320px;box-shadow:0 4px 16px rgba(0,0,0,0.12);transition:opacity .3s';
    document.body.appendChild(el);
  }
  el.style.background = bg || '#f0fdf4';
  el.style.color = color || '#166534';
  el.style.border = `1px solid ${color || '#166534'}33`;
  el.style.opacity = '1';
  el.textContent = msg;
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, 4000);
}
window.loadIntegrationsTab = loadIntegrationsTab;
window.setIntegTab = setIntegTab;
window.showIntegMsg = showIntegMsg;
