// Problem reports, storage inventory and managed cache.
import { api } from '../../api.js';
import { escHtml, showToast, showConfirm } from '../../utils.js';

let problemReportGroups = [];
let closedProblemReports = [];

function problemReportHtml(report, { closed = false } = {}) {
  const id = escHtml(String(report?.id || ''));
  const kind = String(report?.kind || 'other').replaceAll('_', ' ');
  const at = new Date((closed ? report?.closedAt : report?.lastSeen) || '');
  const atLabel = Number.isNaN(at.getTime()) ? 'Unknown time' : at.toLocaleString();
  const meta = closed ? `${report?.subject || 'general'} · ${report?.closedLabel || 'Closed'}` : kind;
  const note = closed && report?.closedNote ? `<p><strong>Note</strong>${escHtml(String(report.closedNote))}</p>` : '';
  const dismiss = `<button class="sk-btn" type="button" data-problem-dismiss="${id}" title="Delete this report">Dismiss</button>`;
  const actions = closed
    ? `<button class="sk-btn" type="button" data-problem-reopen="${id}">Reopen</button>${dismiss}`
    : `<button class="sk-btn" type="button" data-problem-copy="${id}" title="Copy this report as issue-ready Markdown">Copy as issue</button>${dismiss}<button class="sk-btn" type="button" data-problem-close="${id}" aria-expanded="false">Close</button>`;
  return `<article class="settings-problem-report" data-report-id="${id}">
      <div class="settings-problem-report-meta"><span>${escHtml(meta)}</span><time>${escHtml(atLabel)}</time></div>
      <p><strong>Expected</strong>${escHtml(String(report?.expected || ''))}</p><p><strong>Happened</strong>${escHtml(String(report?.happened || ''))}</p><p><strong>Workaround</strong>${escHtml(String(report?.workaround || ''))}</p>${note}
      <div class="settings-problem-report-actions">${actions}</div>${closed ? '' : `
      <form class="settings-problem-report-actions" data-problem-close-form="${id}" hidden><input class="settings-input" name="note" maxlength="300" autocomplete="off" placeholder="Note (optional)" aria-label="Note (optional)"><input class="settings-input" name="pr" inputmode="numeric" autocomplete="off" placeholder="PR number (optional)" aria-label="Pull request that fixed this (optional)"><button class="sk-btn" type="submit">Close report</button></form>`}
    </article>`;
}

function renderProblemReports(data) {
  problemReportGroups = Array.isArray(data?.groups) ? data.groups : [];
  closedProblemReports = Array.isArray(data?.closed) ? data.closed : [];
  const mode = document.getElementById('settings-problem-reports-mode');
  const list = document.getElementById('settings-problem-reports-list');
  const status = document.getElementById('settings-problem-reports-status');
  const clear = document.getElementById('settings-problem-reports-clear');
  if (mode) mode.value = data?.mode || 'off';
  const total = Number(data?.total || 0);
  if (clear) clear.disabled = total + closedProblemReports.length === 0;
  if (status) status.textContent = total ? `${total} open report${total === 1 ? '' : 's'}` : closedProblemReports.length ? 'No open reports.' : 'No agent problem reports.';
  if (!list) return;
  const closedOpen = Boolean(list.querySelector('.settings-problem-reports-closed')?.open);
  list.innerHTML = problemReportGroups.map((group) => {
    const occurrenceCount = Number(group?.occurrenceCount || 0);
    return `<section class="settings-problem-report-group">
    <div class="settings-problem-report-group-title"><strong>${escHtml(String(group?.subject || 'general'))}</strong><span>${occurrenceCount} occurrence${occurrenceCount === 1 ? '' : 's'}</span></div>
    ${(Array.isArray(group?.reports) ? group.reports : []).map((report) => problemReportHtml(report)).join('')}
  </section>`;
  }).join('') + (closedProblemReports.length ? `<details class="settings-problem-report-group settings-problem-reports-closed"${closedOpen ? ' open' : ''}>
    <summary class="settings-problem-report-group-title"><strong>Closed</strong><span>${closedProblemReports.length}</span></summary>
    ${closedProblemReports.map((report) => problemReportHtml(report, { closed: true })).join('')}
  </details>` : '');
}

async function patchProblemReports(body) {
  const data = await api('/api/problem-reports', { method: 'PATCH', body: JSON.stringify(body) });
  if (data?.error) throw new Error(data.error);
  renderProblemReports(data);
}

let storagePoll;
let storageRequest = 0;
export async function loadStorageInventory(action = 'status') {
  const button = document.getElementById('settings-storage-scan');
  const status = document.getElementById('settings-storage-status');
  const results = document.getElementById('settings-storage-results');
  if (!button || !status || !results) return;
  const request = ++storageRequest;
  clearTimeout(storagePoll);
  button.onclick = () => loadStorageInventory(button.dataset.running === 'true' ? 'cancel' : 'scan');
  if (action !== 'status') button.disabled = true;
  try {
    const data = await api('/api/settings/storage/' + action, { method: 'POST', singleAttempt: true });
    if (request !== storageRequest) return;
    const running = data.state === 'running';
    button.dataset.running = String(running);
    button.textContent = running ? 'Stop scan' : data.state === 'idle' ? 'Scan now' : 'Scan again';
    results.hidden = !data.bytes;
    results.replaceChildren();
    if (!data.bytes) { status.textContent = 'Check the gateway computer without changing files.'; return; }
    const format = (n) => {
      const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
      return `${(n / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B','KiB','MiB','GiB','TiB'][unit]}`;
    };
    const row = (label, detail, amount) => {
      const item = document.createElement('div');
      item.className = 'settings-row';
      item.innerHTML = '<div class="settings-row-copy"><div class="settings-row-label"></div><div class="settings-row-help"></div></div><strong></strong>';
      item.querySelector('.settings-row-label').textContent = label;
      item.querySelector('.settings-row-help').textContent = detail;
      item.querySelector('strong').textContent = amount;
      results.append(item);
    };
    const state = running ? 'Scanning' : data.finishedAt ? new Date(data.finishedAt).toLocaleString() : data.state === 'failed' ? 'Scan failed' : 'Stopped';
    status.textContent = `${state} · ${data.files.toLocaleString()} files${data.skipped ? ` · Partial: ${data.skipped.toLocaleString()} skipped` : ''} · File sizes, not space you can free`;
    if (data.total) {
      const critical = data.available < Math.min(3 * 1024 ** 3, data.total * .03);
      const low = data.available < Math.min(10 * 1024 ** 3, data.total * .1);
      row('Workspace drive', `${format(data.total)} total${critical ? ' · Critically low' : low ? ' · Low space' : ''}`, `${format(data.available)} free`);
    }
    const names = { workspace: 'Workspace files', history: 'Undo & checkpoints', runtime: 'Other runtime data', browser: 'Browser profiles', browserCache: 'Browser cache', diagnostics: 'Logs & diagnostics', conversations: 'Chats & memory', backups: 'Backups' };
    const notes = { history: 'Protected recovery data', workspace: 'Projects and personal files', browser: 'Includes logins and site data', browserCache: 'Estimated from browser cache folders', backups: 'Kept for recovery' };
    if (data.bytes.history >= 5 * 1024 ** 3 || (data.oldestHistory && Date.now() - data.oldestHistory >= 30 * 86400000)) notes.history = 'Large or older history · protected for Undo';
    for (const [key, size] of Object.entries(data.bytes).sort((a, b) => b[1] - a[1])) {
      const delta = size - data.previous?.[key];
      if (!size && !delta) continue;
      const growth = delta ? `${delta > 0 ? '+' : '−'}${format(Math.abs(delta))} since last scan` : '';
      row(names[key], [notes[key], growth].filter(Boolean).join(' · '), format(size));
    }
    if (running) storagePoll = setTimeout(() => { if (button.getClientRects().length) loadStorageInventory(); }, 1500);
  } catch {
    if (request === storageRequest) { status.textContent = 'Could not check storage. Try again.'; button.textContent = 'Retry'; button.onclick = () => loadStorageInventory('status'); }
  } finally { if (request === storageRequest) button.disabled = false; }
}

export async function loadProblemReports() {
  const status = document.getElementById('settings-problem-reports-status');
  if (status) status.textContent = 'Loading…';
  try { renderProblemReports(await api('/api/problem-reports')); }
  catch (err) { if (status) status.textContent = `Could not load reports: ${err.message}`; }
}

function findProblemReport(id) {
  for (const group of problemReportGroups) {
    const report = (group.reports || []).find((item) => item.id === id);
    if (report) return report;
  }
  return null;
}

export function wireProblemReports() {
  const panel = document.getElementById('settings-panel-diagnostics');
  if (!panel || panel.dataset.wired) return;
  panel.dataset.wired = 'true';
  panel.querySelector('#settings-problem-reports-mode')?.addEventListener('change', async (event) => {
    event.target.disabled = true;
    try { await patchProblemReports({ mode: event.target.value }); showToast?.('Reporting mode saved', '', 'success'); }
    catch (err) { showToast?.(err.message || 'Save failed', '', 'error'); await loadProblemReports(); }
    finally { event.target.disabled = false; }
  });
  panel.querySelector('#settings-problem-reports-clear')?.addEventListener('click', () => showConfirm('Clear all agent problem reports?', async () => {
    try { await patchProblemReports({ clear: true }); } catch (err) { showToast?.(err.message || 'Clear failed', '', 'error'); }
  }, null, { title: 'Clear reports', confirmText: 'Clear', danger: true }));
  panel.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-problem-close-form]');
    if (!form) return;
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    try { await patchProblemReports({ close: { id: form.dataset.problemCloseForm, pr: form.elements.pr.value, note: form.elements.note.value } }); }
    catch (err) { button.disabled = false; showToast?.(err.message || 'Close failed', '', 'error'); }
  });
  panel.addEventListener('click', async (event) => {
    const close = event.target.closest('[data-problem-close]');
    if (close) {
      const form = close.closest('article').querySelector('form');
      form.hidden = !form.hidden;
      close.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) form.elements.pr.focus();
      return;
    }
    const reopen = event.target.closest('[data-problem-reopen]');
    if (reopen) {
      reopen.disabled = true;
      try { await patchProblemReports({ reopen: reopen.dataset.problemReopen }); } catch (err) { reopen.disabled = false; showToast?.(err.message || 'Reopen failed', '', 'error'); }
      return;
    }
    const dismiss = event.target.closest('[data-problem-dismiss]');
    const copy = event.target.closest('[data-problem-copy]');
    if (dismiss) {
      dismiss.disabled = true;
      try { await patchProblemReports({ dismiss: dismiss.dataset.problemDismiss }); } catch (err) { dismiss.disabled = false; showToast?.(err.message || 'Dismiss failed', '', 'error'); }
    }
    if (copy) {
      const report = findProblemReport(copy.dataset.problemCopy);
      if (!report) return;
      const issue = `## ${report.subject}: ${String(report.kind || 'other').replaceAll('_', ' ')}\n\n**Expected**\n${report.expected}\n\n**Happened**\n${report.happened}\n\n**Workaround**\n${report.workaround}\n\nOccurrences: ${report.count || 1}`;
      try { await navigator.clipboard.writeText(issue); showToast?.('Issue copied', '', 'success'); }
      catch { showToast?.('Copy failed', '', 'error'); }
    }
  });
}
export async function loadManagedCache() {
  const select = document.getElementById('settings-managed-cache');
  const status = document.getElementById('managed-cache-status');
  if (!select || select.dataset.busy) return;
  const hint = 'Soft limit on next launch. Keeps sign-ins and personal Chrome unchanged.';
  const endpoint = '/api/settings/managed-cache';
  select.disabled = true;
  select.dataset.busy = '1';
  try {
    const current = await api(endpoint);
    let saved = String(current.mib);
    select.value = saved;
    if (!current.editable) { status.textContent = 'Change this on the desktop app or an owner-paired phone.'; return; }
    status.textContent = hint;
    select.disabled = false;
    select.onchange = async () => {
      select.disabled = true;
      select.dataset.busy = '1';
      try {
        const result = await api(endpoint, { method: 'POST', body: JSON.stringify({ mib: Number(select.value) }), singleAttempt: true });
        saved = String(result.mib);
        status.textContent = 'Saved. ' + hint;
      } catch { status.textContent = 'Could not save. Use a verified owner device.'; }
      finally { select.value = saved; select.disabled = false; delete select.dataset.busy; }
    };
  } catch { status.textContent = 'Unavailable. Reopen Storage to retry.'; }
  finally { delete select.dataset.busy; }
}
