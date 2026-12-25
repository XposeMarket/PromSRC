// Settle inactive chats.
import { setCachedBusyComposerMode } from '../../features/chat/runtime/busy-composer-mode.js';
import { api } from '../../api.js';

function syncAutoSettleDateVisibility() {
  const select = document.getElementById('settings-auto-settle-after');
  const wrap = document.getElementById('settings-auto-settle-custom-wrap');
  const extra = document.getElementById('settings-auto-settle-extra');
  const date = document.getElementById('settings-auto-settle-custom-date');
  const custom = select?.value === 'custom';
  if (extra) extra.style.display = custom ? 'block' : 'none';
  if (wrap) wrap.style.display = custom ? 'grid' : 'none';
  if (date) {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    date.max = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
  }
}

function renderAutoSettleLastRun(lastRun) {
  const status = document.getElementById('settings-auto-settle-status');
  if (!status) return;
  if (!lastRun) {
    status.textContent = 'Automatic settling is off until you choose a period and save.';
    return;
  }
  const when = Number(lastRun.completedAt) > 0 ? new Date(Number(lastRun.completedAt)).toLocaleString() : 'not yet';
  const action = lastRun.dryRun ? `${Number(lastRun.wouldSettle || 0)} eligible in preview` : `${Number(lastRun.settled || 0)} settled`;
  status.textContent = `Last check: ${when} · ${action} · ${Number(lastRun.scanned || 0)} scanned${lastRun.truncated ? ' · more remain for the next bounded batch' : ''}.`;
}

let generalLoadId = 0;
export async function loadAutoSettleSettings() {
  const loadId = ++generalLoadId;
  const mode = document.getElementById('settings-busy-composer-mode');
  if (mode) mode.disabled = true;
  try {
    const data = await api('/api/settings/session');
    if (loadId !== generalLoadId) return;
    if (!data?.session) throw new Error('Missing session settings');
    const currentMode = setCachedBusyComposerMode(data.session.busyComposerMode);
    if (mode) { mode.value = currentMode; mode.disabled = false; }
    const settings = data.session.autoSettle || {};
    const select = document.getElementById('settings-auto-settle-after');
    const date = document.getElementById('settings-auto-settle-custom-date');
    if (select) {
      const value = settings.mode === 'custom' ? 'custom' : String(Number(settings.afterDays) || 0);
      select.value = ['0', '7', '14', '30', '90', 'custom'].includes(value) ? value : '0';
    }
    if (date) date.value = String(settings.customDate || '');
    syncAutoSettleDateVisibility();
    renderAutoSettleLastRun(data?.session?.autoSettleLastRun || data?.autoSettleLastRun || null);
  } catch (error) {
    const status = document.getElementById('settings-auto-settle-status');
    if (status) status.textContent = `Could not load auto-settle settings: ${error.message}`;
  }
}

export function buildAutoSettlePayloadFromUI() {
  const selected = document.getElementById('settings-auto-settle-after')?.value || '0';
  if (selected !== 'custom') return { afterDays: Number(selected) || 0, activationMode: 'start_now' };
  const customDate = String(document.getElementById('settings-auto-settle-custom-date')?.value || '').trim();
  if (!customDate) throw new Error('Choose a Custom cutoff date first.');
  const localDate = new Date(`${customDate}T00:00:00`);
  return {
    afterDays: 'custom',
    customDate,
    customDateOffsetMinutes: Number.isFinite(localDate.getTime()) ? localDate.getTimezoneOffset() : new Date().getTimezoneOffset(),
    activationMode: 'start_now',
  };
}

export function askAutoSettleActivationMode() {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;padding:18px';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px;max-width:560px;width:100%;box-shadow:0 8px 40px rgba(0,0,0,0.18);font-family:var(--font);color:var(--text)';
    box.innerHTML = `
      <div style="font-size:15px;font-weight:800;margin-bottom:9px">When should auto-settle begin?</div>
      <div style="font-size:13px;color:var(--muted);line-height:1.6;margin-bottom:17px">You chose a past date. Include chats that are already older than that date, or start the inactivity clock from now for existing chats.</div>
      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
        <button data-auto-settle-choice="cancel" type="button" style="border:1px solid color-mix(in srgb, var(--text) 12%, transparent);background:var(--panel-2);color:var(--muted);border-radius:8px;padding:8px 13px;font:inherit;font-size:12px;font-weight:700;cursor:pointer">Cancel</button>
        <button data-auto-settle-choice="start_now" type="button" style="border:1px solid color-mix(in srgb, var(--text) 12%, transparent);background:var(--panel-2);color:var(--text);border-radius:8px;padding:8px 13px;font:inherit;font-size:12px;font-weight:700;cursor:pointer">Start from now</button>
        <button data-auto-settle-choice="apply_existing" type="button" style="border:none;background:var(--brand);color:#fff;border-radius:8px;padding:8px 13px;font:inherit;font-size:12px;font-weight:700;cursor:pointer">Apply to eligible chats</button>
      </div>`;
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    const finish = (value) => { overlay.remove(); resolve(value); };
    box.querySelectorAll('[data-auto-settle-choice]').forEach((button) => {
      button.addEventListener('click', () => finish(button.getAttribute('data-auto-settle-choice') === 'cancel' ? null : button.getAttribute('data-auto-settle-choice')));
    });
    overlay.addEventListener('click', (event) => { if (event.target === overlay) finish(null); });
  });
}

async function previewAutoSettleSettings() {
  const status = document.getElementById('settings-auto-settle-status');
  const button = document.getElementById('settings-auto-settle-preview');
  if (button) button.disabled = true;
  if (status) status.textContent = 'Previewing protected-state checks…';
  try {
    const data = await api('/api/settings/auto-settle/preview', { method: 'POST', body: JSON.stringify({}) });
    const summary = data?.summary || {};
    if (status) status.textContent = `${Number(summary.wouldSettle || 0)} eligible · ${Number(summary.scanned || 0)} scanned · ${Object.keys(summary.skipped || {}).length} protected reason(s).`;
    renderAutoSettleLastRun(summary);
  } catch (error) {
    if (status) status.textContent = `Preview failed: ${error.message}`;
  } finally {
    if (button) button.disabled = false;
  }
}

export function wireAutoSettleControls() {
  const select = document.getElementById('settings-auto-settle-after');
  if (!select || select.dataset.autoSettleWired === 'true') return;
  select.dataset.autoSettleWired = 'true';
  select.addEventListener('change', syncAutoSettleDateVisibility);
  document.getElementById('settings-auto-settle-preview')?.addEventListener('click', previewAutoSettleSettings);
  syncAutoSettleDateVisibility();
}
window.loadAutoSettleSettings = loadAutoSettleSettings;
window.previewAutoSettleSettings = previewAutoSettleSettings;
