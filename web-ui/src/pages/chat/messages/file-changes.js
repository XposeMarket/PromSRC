// File change groups and workspace checkpoints.
import { api } from '../../../api.js';
import { escHtml, showToast, showConfirm } from '../../../utils.js';
import { parentOwnedFileChanges } from '../../../features/chat/core/file-change-ownership.js';
import { encodeInlineJsString } from '../shared.js';
import { addProcessEntry } from '../runtime.js';
import { refreshOpenCanvasFiles } from '../canvas/workspace-files.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

export function normalizeFileChangesPayload(fileChanges) {
  const files = Array.isArray(fileChanges?.files) ? fileChanges.files : [];
  if (!files.length) return null;
  const normalizedFiles = files.map((file) => {
    const pathValue = normalizeCanvasPath(String(file?.path || file?.displayPath || '').trim());
    const displayPath = String(file?.displayPath || pathValue || '').trim();
    const status = String(file?.status || 'modified').toLowerCase();
    return {
      path: pathValue,
      displayPath,
      status: ['added', 'modified', 'deleted', 'renamed'].includes(status) ? status : 'modified',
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
    checkpoint: normalizeWorkspaceCheckpoint(fileChanges?.checkpoint),
  };
}

function normalizeWorkspaceCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== 'object') return null;
  const id = String(checkpoint.id || checkpoint.checkpoint_id || checkpoint.checkpointId || '').trim();
  if (!id) return null;
  return {
    id,
    createdAt: Number(checkpoint.createdAt || checkpoint.created_at || 0) || 0,
    snapshotCount: Math.max(0, Number(checkpoint.snapshotCount || checkpoint.snapshot_count || 0) || 0),
  };
}

function normalizeFileChangeGroups(fileChanges) {
  const groups = Array.isArray(fileChanges?.groups) ? fileChanges.groups : [];
  if (!groups.length) return [];
  return groups.map((group, index) => {
    const data = normalizeFileChangesPayload(group?.fileChanges || group);
    if (!data) return null;
    return {
      id: String(group?.id || group?.source || `group_${index + 1}`),
      label: String(group?.label || (index === 0 ? 'Main agent edits' : 'Background agent edits')).trim(),
      data,
    };
  }).filter(Boolean);
}

function renderFileChangeRow(file) {
  const canOpen = file.path && file.status !== 'deleted';
  const pathArg = encodeInlineJsString(file.path);
  const labelArg = encodeInlineJsString(file.displayPath.split(/[\\/]/).pop() || file.displayPath || 'file');
  const openDiffArgs = canOpen ? `, { openMode: 'diff', diffView: 'turn' }` : '';
  const turnFileDataAttrs = canOpen
    ? `data-turn-file-path="${escHtml(file.path)}" data-turn-file-label="${escHtml(file.displayPath)}" data-turn-file-view="turn"`
    : '';
  const openAttrs = canOpen
    ? `role="button" tabindex="0" ${turnFileDataAttrs} onclick="canvasPresentFile(${pathArg}, ${labelArg}${openDiffArgs})" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();canvasPresentFile(${pathArg}, ${labelArg}${openDiffArgs})}"`
    : 'aria-disabled="true"';
  return `
    <div class="file-change-row ${canOpen ? 'is-openable' : 'is-disabled'}" ${openAttrs}>
      <div class="file-change-main">
        <span class="file-change-path" title="${escHtml(file.displayPath)}">${escHtml(file.displayPath)}</span>
      </div>
      <div class="file-change-counts" aria-label="${file.insertions} additions and ${file.deletions} deletions">
        <span class="ins">+${file.insertions}</span>
        <span class="del">-${file.deletions}</span>
      </div>
    </div>
  `;
}

function renderWorkspaceCheckpointAction(checkpoint) {
  if (!checkpoint?.id) return '';
  const idArg = encodeInlineJsString(checkpoint.id);
  const title = checkpoint.snapshotCount
    ? `Undo this turn (${checkpoint.snapshotCount} snapshots)`
    : 'Undo this turn';
  // Icon-only (Dec 2026): a quiet undo arrow beside the +/- totals, not a tinted text pill.
  const icon = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
  return `<button type="button" class="file-change-restore-btn" title="${escHtml(title)}" aria-label="${escHtml(title)}" onclick="restoreWorkspaceCheckpointFromDiff(${idArg}, this)">${icon}</button>`;
}

function renderFileChangesGroup(data, options = {}) {
  if (!data) return '';
  const files = data.files;
  const visible = files.slice(0, 3);
  const rest = files.slice(3);
  const fileWord = data.summary.fileCount === 1 ? 'file' : 'files';
  const label = String(options.label || '').trim();
  const checkpointAction = renderWorkspaceCheckpointAction(options.checkpoint || data.checkpoint);
  return `
    <details class="p1-change-log"${options.expanded ? ' open' : ''}>
      <summary>${label ? `${escHtml(label)} - ` : ''}${data.summary.fileCount} ${fileWord} changed</summary>
      <div class="file-changes-card">
      <div class="file-changes-head">
        <strong>Changes</strong>
        <span class="file-changes-actions">${checkpointAction}<span class="file-changes-total"><span class="ins">+${data.summary.insertions}</span><span class="del">-${data.summary.deletions}</span></span></span>
      </div>
      <div class="file-change-list">
        ${visible.map(renderFileChangeRow).join('')}
        ${rest.length ? `
          <details class="file-change-more">
            <summary>View ${rest.length} more ${rest.length === 1 ? 'file' : 'files'}</summary>
            ${rest.map(renderFileChangeRow).join('')}
          </details>
        ` : ''}
      </div>
      </div>
    </details>
  `;
}

export function renderFileChanges(fileChanges, options = {}) {
  // Parent turns: saved rows from older clients may hold worker groups, so show
  // only the turn's own edits. Other callers (worker sheet, owner rounds) render
  // their payload as-is. A top-level checkpoint only ever belongs to `main`.
  const payload = options.parentTurn ? parentOwnedFileChanges(fileChanges) : fileChanges;
  const groups = normalizeFileChangeGroups(payload);
  const checkpoint = normalizeWorkspaceCheckpoint(payload?.checkpoint);
  if (groups.length) {
    return `<div class="file-changes-grouped">${groups.map((group) => renderFileChangesGroup(group.data, { expanded: !options.parentTurn, label: group.label, checkpoint: group.id === 'main' ? checkpoint : null })).join('')}</div>`;
  }
  return renderFileChangesGroup(normalizeFileChangesPayload(payload), { expanded: !options.parentTurn });
}

function confirmWorkspaceCheckpointRestore(checkpointId) {
  const id = String(checkpointId || '').trim();
  const message = `Undo this turn?\n\nThis will put every changed file back to its state before that Prometheus turn.`;
  if (typeof showConfirm === 'function') {
    return new Promise((resolve) => {
      showConfirm(
        message,
        () => resolve(true),
        () => resolve(false),
        {
          title: 'Undo turn?',
          confirmText: 'Undo',
          cancelText: 'Cancel',
          danger: true,
          details: id,
        },
      );
    });
  }
  return Promise.resolve(window.confirm(message));
}

async function restoreWorkspaceCheckpointFromDiff(checkpointId, button = null) {
  const id = String(checkpointId || '').trim();
  if (!id) return;
  const approved = await confirmWorkspaceCheckpointRestore(id);
  if (!approved) return;
  const btn = button && typeof button === 'object' ? button : null;
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-loading');
  }
  try {
    const result = await api('/api/canvas/history/restore', {
      method: 'POST',
      body: { checkpoint_id: id, confirm: true },
      timeoutMs: 30000,
    });
    const touched = (Array.isArray(result?.restored) ? result.restored.length : 0) + (Array.isArray(result?.deleted) ? result.deleted.length : 0);
    const restoredChanges = [
      ...(Array.isArray(result?.restored) ? result.restored : []).map((pathValue) => ({ path: pathValue, status: 'modified' })),
      ...(Array.isArray(result?.deleted) ? result.deleted : []).map((pathValue) => ({ path: pathValue, status: 'deleted' })),
    ];
    if (restoredChanges.length) await refreshOpenCanvasFiles({ workspaceChanges: restoredChanges }, { force: true });
    addProcessEntry('info', `Undid workspace turn ${id}${touched ? ` (${touched} path${touched === 1 ? '' : 's'})` : ''}.`);
    showToast('Undo complete', touched ? `Undid ${touched} path${touched === 1 ? '' : 's'}.` : 'Turn undone.', 'success', 2600);
  } catch (err) {
    addProcessEntry('error', `Workspace undo failed: ${String(err?.message || err)}`);
    showToast('Undo failed', String(err?.message || err), 'error', 4000);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-loading');
    }
  }
}

export async function openInFileLocation(targetPath) {
  const p = String(targetPath || '').trim();
  if (!p) return;
  try {
    const res = await fetch('/api/open-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) {
      throw new Error(String(data?.error || `HTTP ${res.status}`));
    }
    addProcessEntry('info', `Opened in file location: ${p}`);
  } catch (err) {
    addProcessEntry('error', `Open path failed: ${String(err?.message || err)}`);
  }
}
window.restoreWorkspaceCheckpointFromDiff = restoreWorkspaceCheckpointFromDiff;
window.openInFileLocation = openInFileLocation;
