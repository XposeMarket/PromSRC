import { icon, rowHtml as row, listHtml as list, esc } from '../../components/step-sheet.js';
import { choices, computerIcon, rememberIcons } from './identity.js';

const heading = title => `<div class="step-head"><h2>${esc(title)}</h2></div>`;
const read = async (get, path) => { try { return await get(path, { timeoutMs: 8000 }); } catch { return null; } };
export async function readDetail(target) {
  const { request, direct, scope, id } = target;
  const [active, stats, separate, prefs] = await Promise.all([
    read(request, '/api/computers/activity'),
    direct && read(direct, '/api/system-stats'),
    id !== 'home' && direct && read(direct, '/api/computers/activity'),
    scope && id === 'home' && read(request, '/api/computers/icons'),
  ]);
  if (prefs) rememberIcons(scope, prefs);
  return { ...target, active, stats, separate, sampled: Date.now() };
}
export function systemRows(stats, computer) {
  const s = stats?.system;
  const health = computer?.online && Date.now() - computer.health?.at < 45000 ? computer.health : null;
  const total = s?.memory_total_gb ?? computer?.system?.memoryGb;
  const used = s?.memory_used_gb ?? (health ? Math.max(0, total - health.freeMemoryGb) : null);
  const cpu = s?.cpu_percent ?? (health ? health.cpuLoad * 100 : null);
  const rows = [];
  if (Number.isFinite(cpu)) rows.push(row({ title: 'CPU', mark: `${Math.round(cpu)}%` }));
  if (Number.isFinite(used) && total > 0) rows.push(row({ title: 'RAM', sub: `${used.toFixed(1)} of ${total.toFixed(1)} GB`, mark: `${Math.round(100 * used / total)}%` }));
  if (s?.memory_pressure) rows.push(row({ title: 'Memory pressure', mark: s.memory_pressure }));
  if (Number.isFinite(s?.app_rss_mb)) rows.push(row({ title: 'App RAM', mark: `${Math.round(s.app_rss_mb)} MB` }));
  if (Number.isFinite(stats?.gateway_process?.rss_mb)) rows.push(row({ title: 'Gateway RAM', mark: `${Math.round(stats.gateway_process.rss_mb)} MB` }));
  if (stats?.gpu?.vram_total_gb > 0) rows.push(row({ title: 'GPU', sub: stats.gpu.name, mark: `${Math.round(stats.gpu.gpu_util_percent)}%` }));
  return list(rows.length ? rows : [row({ title: 'System readings unavailable' })]);
}
function activity(label, data, id) {
  const chats = data?.chats?.filter(chat => chat.computer === id);
  return heading(label) + list(chats?.length ? chats.map(chat => row({ title: chat.title, sub: 'Running', tone: 'on' })) : [row({ title: chats ? 'No running chats' : 'Chat activity unavailable' })]);
}
export function detailHtml(state, computer) {
  const target = state.target;
  if (!target || target.page !== state.page) return '';
  const { scope, id, name, peer } = target;
  const selected = computerIcon(scope, id);
  const picker = `<div class="computer-icons" role="group" aria-label="Computer icon">${choices.map(key => `<button type="button" class="step-icon-btn" data-computers-action="choose-icon" data-icon="${key}" aria-label="${key}" aria-pressed="${selected === key}">${icon(key)}</button>`).join('')}</div>`;
  const detail = state.detail && Date.now() - state.detail.sampled < 20000 ? state.detail : null;
  if (!detail || detail.page !== state.page) return picker + '<p class="step-note">Loading system…</p>';
  return picker + heading('System') + systemRows(detail.stats, state.error ? null : computer)
    + activity(`Chats · ${name}`, detail.active, id === 'home' ? '' : id)
    + (peer ? activity(`Chats · ${peer}`, detail.separate, '') : '');
}
