// Approval wording for places without a card, process run card and task journal.
import { escapeHtml } from '../mobile-shell.js';
import { pmToast } from '../mobile-feedback.js';
import { formatMobileChatTime as _formatChatTime } from '../mobile-format.js';
import { approvalAsk } from '../../features/approvals/approval-ask.js';

export function _pmHumanApproval(approval = {}) {
  const { title, note, code, quote } = approvalAsk(approval);
  return { title, summary: note || code || quote, detail: code };
}

export function _pmIsCommandApproval(approval = {}) {
  const tool = String(approval?.toolName || '').trim();
  const kind = String(approval?.approvalKind || '').trim();
  return kind === 'path_access' || kind === 'command' || kind === 'elevated_command'
    || tool === 'run_command' || tool === 'shell'
    || tool === 'run_command_supervised' || tool === 'start_process';
}

export function _pmCssEscape(value) {
  const raw = String(value || '');
  try {
    if (window.CSS?.escape) return window.CSS.escape(raw);
  } catch {}
  return raw.replace(/["\\\]]/g, '\\$&');
}

export async function _pmLoadApprovalProcessRun(approvalId, host) {
  const processCard = await import('./approval-process.js');
  return processCard._pmLoadApprovalProcessRun(approvalId, host);
}

export function _wireMobileProcessRunActions(root = document) {
  if (!root.querySelector?.('[data-pm-process-action]')) return;
  import('./approval-process.js').then(card => card._wireMobileProcessRunActions(root))
    .catch(() => pmToast('Could not load command controls', 'error'));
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


export const _pmApprovalCanSave = (approval = {}) => approvalAsk(approval).save;

export function _pmHasProcessRun(approval = {}) {
  return _pmIsCommandApproval(approval)
    && String(approval?.approvalKind || '').trim() !== 'elevated_command';
}
