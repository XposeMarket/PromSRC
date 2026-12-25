// File change groups and workspace checkpoints.
import { latestMobileEditOwner } from '../../mobile-thread-order.js';
import { escapeHtml } from '../../mobile-shell.js';
import { pmToast } from '../../mobile-feedback.js';
import { mobileGatewayFetch } from '../../mobile-api.js';
import { wsEventBus } from '../../../ws.js';
import { __pmChat } from '../state.js';
import { _mobileMediaKind, _mobileMediaUrl, _openMobileMediaTarget } from './media.js';

wsEventBus.on('workspace_changes', (message = {}) => {
  if (_mergeMobileWorkspaceChangeEvent(message)) {
    window.__pmRenderActiveChatThread?.();
  }
});


export function _normalizeMobileFileChanges(fileChanges) {
  const files = Array.isArray(fileChanges?.files) ? fileChanges.files : [];
  if (!files.length) return null;
  const normalizedFiles = files.map((file) => {
    const path = String(file?.path || file?.displayPath || '').trim();
    const displayPath = String(file?.displayPath || path || '').trim();
    // displayPath can be relative to the repo the tracker watched (e.g. a PR
    // worktree), not the workspace root, so prefer the absolute path to open.
    const pathIsAbsolute = /^(?:[a-zA-Z]:[\\/]|\/)/.test(path);
    const openPath = pathIsAbsolute ? path : (displayPath || path);
    const statusRaw = String(file?.status || 'modified').toLowerCase();
    const status = ['added', 'modified', 'deleted', 'renamed'].includes(statusRaw) ? statusRaw : 'modified';
    return {
      path,
      openPath,
      displayPath,
      status,
      insertions: Math.max(0, Number(file?.insertions) || 0),
      deletions: Math.max(0, Number(file?.deletions) || 0),
      binary: file?.binary === true,
    };
  }).filter((file) => file.displayPath || file.path);
  if (!normalizedFiles.length) return null;
  const summary = fileChanges?.summary && typeof fileChanges.summary === 'object' ? fileChanges.summary : {};
  return {
    summary: {
      fileCount: Math.max(normalizedFiles.length, Number(summary.fileCount) || 0),
      insertions: Math.max(0, Number(summary.insertions) || normalizedFiles.reduce((sum, file) => sum + file.insertions, 0)),
      deletions: Math.max(0, Number(summary.deletions) || normalizedFiles.reduce((sum, file) => sum + file.deletions, 0)),
    },
    files: normalizedFiles,
    checkpoint: _normalizeMobileWorkspaceCheckpoint(fileChanges?.checkpoint),
  };
}

function _mergeMobileWorkspaceChangeEvent(event = {}) {
  const run = event?.run && typeof event.run === 'object' ? event.run : {};
  const sessionId = String(event.sessionId || run.sessionId || '').trim();
  if (!sessionId || sessionId !== String(__pmChat.activeSessionId || '').trim()) return false;
  const incoming = _normalizeMobileFileChanges({
    files: event.workspaceChanges || run.workspaceChanges || event.workspace_changes,
    summary: event.summary,
  });
  if (!incoming) return false;
  const thread = Array.isArray(__pmChat.threads?.[sessionId]) ? __pmChat.threads[sessionId] : [];
  const target = latestMobileEditOwner(thread);
  if (!target) return false;
  const existing = _normalizeMobileFileChanges(target.fileChanges);
  const files = [...(existing?.files || []), ...incoming.files];
  const byPath = new Map(files.map((file) => [String(file.path || file.displayPath).toLowerCase(), file]));
  // The normalizer derives the summary from these deduplicated files.
  target.fileChanges = _normalizeMobileFileChanges({ files: Array.from(byPath.values()) });
  return true;
}

function _normalizeMobileWorkspaceCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== 'object') return null;
  const id = String(checkpoint.id || checkpoint.checkpoint_id || checkpoint.checkpointId || '').trim();
  if (!id) return null;
  return {
    id,
    createdAt: Number(checkpoint.createdAt || checkpoint.created_at || 0) || 0,
    snapshotCount: Math.max(0, Number(checkpoint.snapshotCount || checkpoint.snapshot_count || 0) || 0),
  };
}

function _normalizeMobileFileChangeGroups(fileChanges) {
  const groups = Array.isArray(fileChanges?.groups) ? fileChanges.groups : [];
  if (!groups.length) return [];
  return groups.map((group, index) => {
    const data = _normalizeMobileFileChanges(group?.fileChanges || group);
    if (!data) return null;
    return {
      id: String(group?.id || group?.source || `group_${index + 1}`),
      label: String(group?.label || (index === 0 ? 'Main agent edits' : 'Background agent edits')).trim(),
      data,
    };
  }).filter(Boolean);
}

function _renderMobileFileChangeRow(file) {
  const openPath = String(file.openPath || file.path || '').trim();
  const canOpen = openPath && file.status !== 'deleted';
  const kind = _mobileMediaKind({ path: openPath, name: file.displayPath });
  return `
    <div class="pm-file-change-row ${canOpen ? 'is-openable' : 'is-disabled'}"
      ${canOpen ? `data-pm-file-change-path="${escapeHtml(openPath)}" data-pm-file-change-name="${escapeHtml(file.displayPath.split(/[\\/]/).pop() || file.displayPath || 'file')}" data-pm-file-change-kind="${escapeHtml(kind)}"` : 'aria-disabled="true"'}>
      <div class="pm-file-change-main">
        ${file.binary || file.status !== 'modified' ? `<span class="pm-file-change-status ${escapeHtml(file.status)}">${escapeHtml(file.binary ? 'binary' : file.status)}</span>` : ''}
        <span class="pm-file-change-path">${escapeHtml(file.displayPath)}</span>
      </div>
      <div class="pm-file-change-counts">
        <span class="ins">+${file.insertions}</span>
        <span class="del">-${file.deletions}</span>
      </div>
    </div>
  `;
}

function _renderMobileWorkspaceCheckpointAction(checkpoint) {
  if (!checkpoint?.id) return '';
  const title = checkpoint.snapshotCount
    ? `Undo this turn (${checkpoint.snapshotCount} snapshots)`
    : 'Undo this turn';
  // Icon-only, same as desktop: a quiet undo arrow, not a tinted text pill.
  const icon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
  return `<button type="button" class="pm-file-change-restore-btn" data-pm-restore-checkpoint="${escapeHtml(checkpoint.id)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">${icon}</button>`;
}

function _renderMobileFileChangesGroup(data, options = {}) {
  if (!data) return '';
  const visible = data.files.slice(0, 3);
  const rest = data.files.slice(3);
  const fileWord = data.summary.fileCount === 1 ? 'file' : 'files';
  const label = String(options.label || '').trim();
  const checkpointAction = _renderMobileWorkspaceCheckpointAction(options.checkpoint || data.checkpoint);
  return `
    <details class="p1-change-log"${options.expanded ? ' open' : ''}>
      <summary>${label ? `${escapeHtml(label)} - ` : ''}${data.summary.fileCount} ${fileWord} changed</summary>
      <div class="pm-file-changes-card pm-file-changes-card--turn-summary">
      <div class="pm-file-changes-head">
        <strong>Changes</strong>
        <span class="pm-file-changes-actions">${checkpointAction}<span class="pm-file-changes-total"><em class="ins">+${data.summary.insertions}</em><em class="del">-${data.summary.deletions}</em></span></span>
      </div>
      <div class="pm-file-change-list">
        ${visible.map(_renderMobileFileChangeRow).join('')}
        ${rest.length ? `
          <details class="pm-file-change-more">
            <summary>View ${rest.length} more ${rest.length === 1 ? 'file' : 'files'}</summary>
            ${rest.map(_renderMobileFileChangeRow).join('')}
          </details>
        ` : ''}
      </div>
      </div>
    </details>
  `;
}

// Parent rows filter legacy worker groups before calling this.
export function _renderMobileFileChanges(fileChanges, { expanded = true } = {}) {
  const groups = _normalizeMobileFileChangeGroups(fileChanges);
  const checkpoint = _normalizeMobileWorkspaceCheckpoint(fileChanges?.checkpoint);
  if (groups.length) {
    // A top-level checkpoint only ever belongs to `main`, never to a position.
    return `<div class="pm-file-changes-grouped">${groups.map((group) => _renderMobileFileChangesGroup(group.data, { expanded, label: group.label, checkpoint: group.id === 'main' ? checkpoint : null })).join('')}</div>`;
  }
  return _renderMobileFileChangesGroup(_normalizeMobileFileChanges(fileChanges), { expanded });
}

export function _mergeMobileFileChangeSummaries(current, incoming) {
  if (!current) return incoming || null;
  if (!incoming) return current;
  const groups = new Map();
  const add = (value, fallback) => {
    const entries = Array.isArray(value?.groups)
      ? value.groups
      : [{ id: fallback, source: fallback, label: fallback === 'main' ? 'Main agent edits' : 'Background agent edits', fileChanges: value }];
    entries.forEach((group, index) => {
      const key = String(group?.source || group?.id || `${fallback}_${index}`);
      groups.set(key, group);
    });
  };
  add(current, 'main');
  add(incoming, 'recovered');
  return { groups: [...groups.values()] };
}

async function _restoreMobileWorkspaceCheckpoint(checkpointId, button = null) {
  const id = String(checkpointId || '').trim();
  if (!id) return;
  const approved = window.confirm?.('Restore this turn checkpoint?\n\nThis will put every changed file back to its state before that Prometheus turn.') ?? false;
  if (!approved) return;
  const btn = button && typeof button === 'object' ? button : null;
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-loading');
  }
  try {
    const result = await mobileGatewayFetch('/api/canvas/history/restore', {
      method: 'POST',
      body: JSON.stringify({ checkpoint_id: id, confirm: true }),
      timeoutMs: 30000,
    });
    const touched = (Array.isArray(result?.restored) ? result.restored.length : 0) + (Array.isArray(result?.deleted) ? result.deleted.length : 0);
    pmToast(touched ? `Restored ${touched} path${touched === 1 ? '' : 's'}` : 'Restored checkpoint', 'success');
  } catch (err) {
    pmToast(`Restore failed: ${String(err?.message || err)}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-loading');
    }
  }
}

export function _wireMobileCheckpointRestoreButtons(root = document) {
  root?.querySelectorAll?.('[data-pm-restore-checkpoint]')?.forEach((button) => {
    if (button.dataset.pmRestoreCheckpointWired === '1') return;
    button.dataset.pmRestoreCheckpointWired = '1';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      _restoreMobileWorkspaceCheckpoint(button.getAttribute('data-pm-restore-checkpoint') || '', button);
    });
  });
}

export function _wireMobileFileChangeRows(root = document) {
  root?.querySelectorAll?.('[data-pm-file-change-path]')?.forEach((row) => {
    if (row.dataset.pmFileChangeWired === '1') return;
    row.dataset.pmFileChangeWired = '1';
    row.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const path = row.getAttribute('data-pm-file-change-path') || '';
      const name = row.getAttribute('data-pm-file-change-name') || path.split(/[\\/]/).pop() || 'File';
      const kind = row.getAttribute('data-pm-file-change-kind') || _mobileMediaKind({ path, name });
      _openMobileMediaTarget({
        kind,
        path,
        name,
        openMode: 'diff',
        src: path ? _mobileMediaUrl({ path }, 'inline') : '',
        download: path ? _mobileMediaUrl({ path }, 'download') : '',
      });
    });
  });
}
