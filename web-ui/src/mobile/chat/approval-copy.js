// Approval titles, human text, process run card and task journal.
import { escapeHtml } from '../mobile-shell.js';
import { pmToast } from '../mobile-feedback.js';
import { formatMobileChatTime as _formatChatTime } from '../mobile-format.js';
import { remoteComputerCard } from '../../features/approvals/remote-computer-card.js';
import {
  loadMobileProcessRuns, loadMobileProcessRunLog, rerunMobileProcessRun, killMobileProcessRun, submitMobileProcessInput,
} from '../mobile-api.js';

function _pmApprovalToolLabel(tool = '') {
  const name = String(tool || '').trim();
  if (name === 'desktop_click') return 'Desktop click';
  if (name === 'desktop_press_key') return 'Desktop keypress';
  if (name === 'browser_click') return 'Browser click';
  if (name === 'browser_press_key' || name === 'browser_key') return 'Browser keypress';
  if (name === 'run_command') return 'Command';
  return name ? name.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) : 'Action';
}

export function _pmHumanApproval(approval = {}) {
  const tool = String(approval?.toolName || '').trim();
  const kind = String(approval?.approvalKind || '').trim();
  const args = approval?.toolArgs && typeof approval.toolArgs === 'object' ? approval.toolArgs : {};
  const finalAction = approval?.finalAction || null;
  const isDevSource = kind === 'dev_source_edit' || tool === 'request_dev_source_edit';
  const isDevApply = kind === 'dev_apply_live' || tool === 'prom_apply_dev_changes';
  const isFinalAction = kind === 'final_action' || tool === 'request_final_action_approval';
  const remote = remoteComputerCard(approval);
  if (remote) return remote;
  if (isFinalAction) {
    const actionKind = String(finalAction?.actionKind || args.action_kind || 'continue').trim();
    const target = String(finalAction?.targetLabel || args.target_label || 'final action').trim();
    return {
      title: 'Final action approval',
      summary: String(finalAction?.summary || approval?.reason || `Ready to ${actionKind}.`).trim(),
      detail: target,
    };
  }
  if (isDevSource) {
    const files = Array.isArray(approval?.devSourceEdit?.allowedFiles) ? approval.devSourceEdit.allowedFiles : [];
    return {
      title: 'Dev source edit approval',
      summary: String(approval?.reason || 'Approve scoped source edits for this session.').trim(),
      detail: files.length ? `${files.length} file${files.length === 1 ? '' : 's'} requested` : '',
    };
  }
  if (isDevApply) {
    const apply = approval?.devApplyLive || {};
    const files = Array.isArray(apply.files) ? apply.files : [];
    const members = Array.isArray(apply.memberIds) ? apply.memberIds : [];
    return {
      title: 'Apply verified dev changes live',
      summary: 'Restart/reload Prometheus for the verified changes.',
      detail: `${members.length || 1} edit${members.length === 1 ? '' : 's'}, ${files.length} file${files.length === 1 ? '' : 's'} · auto-rejects in 30 minutes`,
    };
  }
  if (kind === 'path_access') {
    const p = String(approval?.pathAccess?.requestedPath || args.path || '').trim();
    return {
      title: 'Path access',
      summary: 'Prometheus needs to access a directory outside the workspace.',
      detail: p,
    };
  }
  if (kind === 'elevated_command') {
    return {
      title: 'Administrator command',
      summary: 'Run this exact command with Windows administrator privileges after your one-shot approval.',
      detail: String(args.command || '').trim(),
    };
  }
  if (tool === 'run_command' || tool === 'shell' || tool === 'run_command_supervised' || tool === 'start_process') {
    const boundary = approval?.commandBoundary || null;
    const scope = String(boundary?.scope || '').trim();
    return {
      title: scope && scope !== 'workspace' ? 'Outside-workspace command' : 'Command approval',
      summary: scope && scope !== 'workspace' ? `May change ${scope.replace(/_/g, ' ')} state.` : (args.cwd ? `Run command in ${args.cwd}` : 'Run command'),
      detail: String(args.command || '').trim(),
    };
  }
  if (tool.startsWith('desktop_')) {
    const windowLabel = String(args.window_name || '').trim();
    const target = args.element != null
      ? `Element ${args.element}`
      : Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))
        ? `Point ${Number(args.x)}, ${Number(args.y)}`
        : '';
    return {
      title: 'Desktop action',
      summary: `${_pmApprovalToolLabel(tool)}${windowLabel ? ` in ${windowLabel}` : ''}.`,
      detail: target,
    };
  }
  if (tool.startsWith('browser_')) {
    const target = String(args.element || args.selector || (args.ref != null ? `ref ${args.ref}` : '')).trim();
    return {
      title: 'Browser action',
      summary: _pmApprovalToolLabel(tool),
      detail: target,
    };
  }
  return {
    title: _pmApprovalTitle(approval),
    summary: String(approval?.reason || approval?.action || approval?.summary || '').trim(),
    detail: '',
  };
}

export function _pmApprovalTechnicalText(approval = {}) {
  const args = approval?.toolArgs && typeof approval.toolArgs === 'object' ? approval.toolArgs : {};
  const parts = [];
  const reason = String(approval?.reason || '').trim();
  const action = String(approval?.action || '').trim();
  if (reason) parts.push(`Reason: ${reason}`);
  if (action) parts.push(`Action: ${action}`);
  if (Object.keys(args).length) {
    try { parts.push(JSON.stringify(args, null, 2)); }
    catch { parts.push(String(args)); }
  }
  return parts.join('\n\n').trim();
}

export function _pmApprovalTitle(approval) {
  const tool = String(approval?.toolName || '').trim();
  if (approval?.approvalKind === 'elevated_command') return 'Administrator command';
  if (approval?.approvalKind === 'dev_source_edit' || tool === 'request_dev_source_edit') return 'Dev source edit approval';
  if (approval?.approvalKind === 'dev_apply_live' || tool === 'prom_apply_dev_changes') return 'Apply verified dev changes live';
  if (approval?.approvalKind === 'final_action' || tool === 'request_final_action_approval') return 'Final action approval';
  if (tool === 'run_command') return 'Command approval';
  if (tool.startsWith('desktop_')) return 'Desktop action';
  if (tool.startsWith('browser_')) return 'Browser action';
  return 'Tool approval';
}

export function _pmIsCommandApproval(approval = {}) {
  const tool = String(approval?.toolName || '').trim();
  const kind = String(approval?.approvalKind || '').trim();
  return kind === 'path_access' || kind === 'command' || kind === 'elevated_command'
    || tool === 'run_command' || tool === 'shell'
    || tool === 'run_command_supervised' || tool === 'start_process';
}

function _pmFormatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0ms';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}s`;
  const minutes = Math.floor(n / 60000);
  const seconds = Math.round((n % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function _pmProcessRunText(run = {}, log = null, tab = 'combined') {
  const fromLog = log && typeof log === 'object' ? log : null;
  if (tab === 'stdout') return String(fromLog?.stdout ?? run.stdoutTail ?? run.stdout ?? '');
  if (tab === 'stderr') return String(fromLog?.stderr ?? run.stderrTail ?? run.stderr ?? '');
  return String(fromLog?.combined ?? run.outputTail ?? [run.stdoutTail, run.stderrTail].filter(Boolean).join('\n') ?? '');
}

export function _pmCssEscape(value) {
  const raw = String(value || '');
  try {
    if (window.CSS?.escape) return window.CSS.escape(raw);
  } catch {}
  return raw.replace(/["\\\]]/g, '\\$&');
}

function _pmRenderProcessRunCard(run = {}, { log = null, tab = 'combined' } = {}) {
  const id = String(run.runId || run.id || '').trim();
  if (!id) return '';
  const status = String(run.state || run.status || 'unknown').toLowerCase();
  const shell = [run.shell || 'auto', run.pty ? 'pty' : 'pipe'].filter(Boolean).join(' / ');
  const duration = run.durationMs != null ? _pmFormatDuration(run.durationMs) : (run.startedAt ? 'running' : '0ms');
  const exit = run.exitCode == null ? 'pending' : String(run.exitCode);
  const waiting = run.waitingForInputHint ? 'Waiting for input' : '';
  const output = _pmProcessRunText(run, log, tab);
  const compactOutput = output ? output.slice(-5000) : 'No output yet.';
  const meta = [
    ['cwd', run.cwd || 'workspace'],
    ['shell', shell],
    ['status', status],
    ['duration', duration],
    ['exit', exit],
  ];
  return `<section class="pm-process-card" data-pm-process-run="${escapeHtml(id)}" data-pm-process-tab="${escapeHtml(tab)}">
    <div class="pm-process-head">
      <div>
        <span>Command run</span>
        <strong>${escapeHtml(run.title || run.command || id)}</strong>
      </div>
      <b class="pm-process-pill ${escapeHtml(status)}">${escapeHtml(status)}</b>
    </div>
    <div class="pm-process-meta">${meta.map(([k, v]) => `<span><b>${escapeHtml(k)}</b>${escapeHtml(String(v))}</span>`).join('')}</div>
    ${waiting ? `<div class="pm-process-hint">${escapeHtml(waiting)}</div>` : ''}
    ${run.completionSummary ? `<div class="pm-process-summary">${escapeHtml(String(run.completionSummary))}</div>` : ''}
    ${run.failureSummary ? `<div class="pm-process-summary failure">${escapeHtml(String(run.failureSummary))}</div>` : ''}
    <div class="pm-process-terminal">
      <div class="pm-process-terminal-bar"><span>Ran command</span><span class="pm-process-live-state">${status === 'exited' ? 'completed' : 'streaming'}</span></div>
      <pre class="pm-process-command"><span>$</span> ${escapeHtml(run.command || '')}</pre>
      <pre class="pm-process-log" data-pm-process-output="${escapeHtml(id)}">${escapeHtml(compactOutput)}</pre>
    </div>
    <div class="pm-process-tabs" role="tablist">
      ${['combined', 'stdout', 'stderr'].map((name) => `<button type="button" class="${tab === name ? 'active' : ''}" data-pm-process-action="tab" data-tab="${name}" data-run-id="${escapeHtml(id)}">${name}</button>`).join('')}
    </div>
    <div class="pm-process-actions">
      <button type="button" data-pm-process-action="refresh" data-run-id="${escapeHtml(id)}">Live tail</button>
      <button type="button" data-pm-process-action="copy" data-run-id="${escapeHtml(id)}">Copy output</button>
      <button type="button" data-pm-process-action="full-log" data-run-id="${escapeHtml(id)}">Open full log</button>
      <button type="button" data-pm-process-action="rerun" data-run-id="${escapeHtml(id)}">Rerun</button>
      <button type="button" data-pm-process-action="kill" data-run-id="${escapeHtml(id)}" ${status === 'running' ? '' : 'disabled'}>Kill</button>
    </div>
    <div class="pm-process-input">
      <input type="text" placeholder="Send input" data-pm-process-input="${escapeHtml(id)}" ${run.stdinOpen === false ? 'disabled' : ''}>
      <button type="button" data-pm-process-action="send-input" data-run-id="${escapeHtml(id)}" ${run.stdinOpen === false ? 'disabled' : ''}>Send</button>
    </div>
  </section>`;
}

function _pmProcessLogSnapshot(root) {
  const log = root?.querySelector?.('.pm-process-log');
  if (!log) return null;
  return {
    scrollTop: log.scrollTop || 0,
    distanceFromBottom: Math.max(0, log.scrollHeight - log.scrollTop - log.clientHeight),
    nearBottom: (log.scrollHeight - log.scrollTop - log.clientHeight) < 48,
  };
}

function _pmRestoreProcessLogSnapshot(root, snapshot) {
  const log = root?.querySelector?.('.pm-process-log');
  if (!log || !snapshot) return;
  const apply = () => {
    if (snapshot.nearBottom) log.scrollTop = log.scrollHeight;
    else log.scrollTop = Math.max(0, log.scrollHeight - log.clientHeight - Number(snapshot.distanceFromBottom || 0));
  };
  apply();
  requestAnimationFrame(apply);
}

export function _pmRenderCommandRunLink(approval = {}) {
  if (!_pmHasProcessRun(approval) || !approval.id) return '';
  return `<div class="pm-process-approval-link">
    <button type="button" data-pm-process-action="load-approval" data-approval-id="${escapeHtml(approval.id)}">Open terminal</button>
    <div class="pm-process-approval-host" data-process-approval-host="${escapeHtml(approval.id)}"></div>
  </div>`;
}

export async function _pmLoadApprovalProcessRun(approvalId, host) {
  if (!approvalId || !host) return;
  const toggle = host.parentElement?.querySelector?.('[data-pm-process-action="load-approval"]');
  const scrollSnapshot = _pmProcessLogSnapshot(host);
  host.dataset.terminalOpen = '1';
  if (toggle) toggle.textContent = 'Close terminal';
  if (!host.querySelector('.pm-process-card')) host.innerHTML = '<div class="pm-process-loading">Loading command run...</div>';
  try {
    let run = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const runs = await loadMobileProcessRuns(100);
      run = runs.find((item) => String(item?.approvalId || '') === String(approvalId))
        || runs.find((item) => String(item?.runId || '') === String(approvalId));
      if (run) break;
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!run) {
      host.innerHTML = '<div class="pm-process-loading">No command run has been recorded for this approval yet.</div>';
      return;
    }
    const log = await loadMobileProcessRunLog(run.runId, 200000).catch(() => null);
    host.innerHTML = _pmRenderProcessRunCard(run, { log });
    _wireMobileProcessRunActions(host);
    _pmRestoreProcessLogSnapshot(host, scrollSnapshot);
  } catch (err) {
    host.innerHTML = `<div class="pm-process-loading error">${escapeHtml(err.message || 'Could not load command run')}</div>`;
  }
}

async function _pmRefreshMobileProcessCard(card, tab = '') {
  const runId = String(card?.getAttribute?.('data-pm-process-run') || '').trim();
  if (!runId) return;
  const activeTab = tab || card.getAttribute('data-pm-process-tab') || 'combined';
  const host = card.parentElement;
  const scrollSnapshot = _pmProcessLogSnapshot(card);
  try {
    const [runs, log] = await Promise.all([
      loadMobileProcessRuns(100),
      loadMobileProcessRunLog(runId, 200000).catch(() => null),
    ]);
    const run = runs.find((item) => String(item?.runId || '') === runId) || { runId };
    if (host) {
      host.innerHTML = _pmRenderProcessRunCard(run, { log, tab: activeTab });
      _wireMobileProcessRunActions(host);
      _pmRestoreProcessLogSnapshot(host, scrollSnapshot);
    }
  } catch (err) {
    pmToast(err.message || 'Could not refresh command run', 'error');
  }
}

export function _wireMobileProcessRunActions(root = document) {
  root.querySelectorAll?.('[data-pm-process-action]')?.forEach((btn) => {
    if (btn.dataset.pmProcessWired === '1') return;
    btn.dataset.pmProcessWired = '1';
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const action = btn.getAttribute('data-pm-process-action') || '';
      const runId = btn.getAttribute('data-run-id') || '';
      const card = btn.closest('.pm-process-card');
      try {
        if (action === 'load-approval') {
          const approvalId = btn.getAttribute('data-approval-id') || '';
          const host = btn.parentElement?.querySelector(`[data-process-approval-host="${_pmCssEscape(approvalId)}"]`);
          if (host?.dataset.terminalOpen === '1') {
            host.innerHTML = '';
            host.dataset.terminalOpen = '0';
            btn.textContent = 'Open terminal';
            return;
          }
          await _pmLoadApprovalProcessRun(approvalId, host);
          _wireMobileProcessRunActions(host || root);
        } else if (action === 'tab') {
          await _pmRefreshMobileProcessCard(card, btn.getAttribute('data-tab') || 'combined');
        } else if (action === 'refresh' || action === 'full-log') {
          await _pmRefreshMobileProcessCard(card, card?.getAttribute('data-pm-process-tab') || 'combined');
          if (action === 'full-log') pmToast('Full log loaded', 'success');
        } else if (action === 'copy') {
          const text = card?.querySelector('.pm-process-log')?.textContent || '';
          await navigator.clipboard?.writeText(text);
          pmToast('Output copied', 'success');
        } else if (action === 'rerun') {
          btn.disabled = true;
          const r = await rerunMobileProcessRun(runId);
          const host = card?.parentElement;
          if (host && r?.run) {
            host.innerHTML = _pmRenderProcessRunCard(r.run);
            _wireMobileProcessRunActions(host);
          }
          pmToast('Command rerun started', 'success');
        } else if (action === 'kill') {
          btn.disabled = true;
          await killMobileProcessRun(runId);
          await _pmRefreshMobileProcessCard(card);
          pmToast('Kill sent', 'success');
        } else if (action === 'send-input') {
          const input = card?.querySelector(`[data-pm-process-input="${_pmCssEscape(runId)}"]`);
          const value = input?.value || '';
          if (!value) return;
          await submitMobileProcessInput(runId, value);
          input.value = '';
          pmToast('Input sent', 'success');
        }
      } catch (err) {
        btn.disabled = false;
        pmToast(err.message || 'Command action failed', 'error');
      }
    });
  });
}

export function _pmRenderTaskJournal(journal) {
  const entries = Array.isArray(journal) ? journal.slice().reverse() : [];
  if (!entries.length) return `<div class="pm-card-body">No process log entries yet.</div>`;
  return `<div class="pm-task-journal" data-pm-task-journal>${entries.map(entry => {
    const time = entry?.t ? _formatChatTime(entry.t) : '';
    const type = String(entry?.type || 'event');
    const content = String(entry?.content || entry?.detail || '').trim();
    const color = type === 'error' ? '#d8473a' : type === 'tool_call' ? '#0d4faf' : type === 'tool_result' ? '#2f7d44' : type === 'reasoning' ? '#6d2d9e' : type === 'pause' ? '#7c4d00' : 'var(--pm-muted)';
    const typeClass = type.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
    const detail = String(entry?.detail || '').trim();
    const detailHtml = detail && detail !== content
      ? `<details class="pm-task-journal-detail"><summary>View full output</summary><pre>${escapeHtml(detail)}</pre></details>`
      : '';
    return `<div class="pm-task-journal-row type-${escapeHtml(typeClass)}" style="display:grid;grid-template-columns:54px 82px 1fr;gap:6px;padding:7px 8px;border-bottom:1px solid var(--pm-border);">
      <span style="color:var(--pm-muted);">${escapeHtml(time)}</span>
      <span style="color:${color};font-weight:800;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(type)}</span>
      <span style="white-space:pre-wrap;word-break:break-word;color:var(--pm-text-soft);">${escapeHtml(content)}${detailHtml}</span>
    </div>`;
  }).join('')}</div>`;
}


export function _pmApprovalCanSave(approval = {}) {
  return _pmIsCommandApproval(approval)
    && approval?.oneShot !== true
    && String(approval?.approvalKind || '').trim() !== 'elevated_command';
}

export function _pmHasProcessRun(approval = {}) {
  return _pmIsCommandApproval(approval)
    && String(approval?.approvalKind || '').trim() !== 'elevated_command';
}
