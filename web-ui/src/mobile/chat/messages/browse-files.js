// In-chat file browser cards.
import { ICONS, escapeHtml } from '../../mobile-shell.js';

export const PM_MOBILE_BROWSE_CACHE_TTL_MS = 45_000;
export const pmMobileBrowseCache = new Map();

function _browseFileIcon(kind) {
  if (kind === 'image') return ICONS.image;
  if (kind === 'video') return ICONS.video;
  if (kind === 'audio') return ICONS.volume;
  return ICONS.doc;
}

function _browseFolderIcon() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>';
}

function _browseViewIcon(view) {
  if (view === 'grid') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>';
}

function _formatBrowseDate(value) {
  const raw = value || 0;
  const date = typeof raw === 'number' ? new Date(raw) : new Date(String(raw));
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '';
  }
}

function _formatBrowseSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function _browseMeta(parts) {
  return parts.filter(Boolean).join(' · ');
}

function _filterBrowseEntries(entries, query) {
  const q = String(query || '').trim().toLowerCase();
  const list = Array.isArray(entries) ? entries : [];
  if (!q) return list;
  return list.filter((entry) => String(entry?.name || entry?.path || '').toLowerCase().includes(q));
}

function _browseSectionHtml({ id, title, icon, entries, expanded, view, kind }) {
  const list = Array.isArray(entries) ? entries : [];
  const visible = expanded ? list : list.slice(0, 5);
  const rows = visible.map((entry) => {
    const name = String(entry.name || entry.path || (kind === 'dir' ? 'Folder' : 'File'));
    const date = _formatBrowseDate(entry.modifiedAt || entry.mtime);
    const meta = kind === 'dir'
      ? _browseMeta([date, Number.isFinite(Number(entry.itemCount)) ? `${Number(entry.itemCount)} items` : ''])
      : _browseMeta([date, _formatBrowseSize(entry.size)]);
    const attrs = kind === 'dir'
      ? `data-browse-nav="${escapeHtml(entry.path || '')}"`
      : `data-browse-open="${escapeHtml(entry.path || '')}" data-browse-kind="${escapeHtml(entry.kind || 'file')}" data-browse-name="${escapeHtml(name)}"`;
    const entryIcon = kind === 'dir' ? _browseFolderIcon() : _browseFileIcon(entry.kind);
    return `
      <button type="button" class="pm-browse-row ${kind}" ${attrs}>
        <span class="pm-browse-row-icon">${entryIcon}</span>
        <span class="pm-browse-row-main">
          <span class="pm-browse-row-name">${escapeHtml(name)}</span>
          ${meta ? `<span class="pm-browse-row-meta">${escapeHtml(meta)}</span>` : ''}
        </span>
        <span class="pm-browse-row-more" aria-hidden="true">${ICONS.dots}</span>
      </button>`;
  }).join('');
  const empty = !list.length ? `<div class="pm-browse-empty">${kind === 'dir' ? 'No folders' : 'No files'}</div>` : '';
  const toggle = list.length > 5
    ? `<button type="button" class="pm-browse-show-all" data-browse-toggle="${escapeHtml(id)}">${expanded ? 'Show fewer' : `Show all ${title.toLowerCase()}`} <span>${expanded ? '&uarr;' : '&darr;'}</span></button>`
    : '';
  return `
    <section class="pm-browse-section ${view}${expanded ? ' expanded' : ''}">
      <header class="pm-browse-section-head">
        <span class="pm-browse-section-title"><span class="pm-browse-section-icon">${icon}</span>${escapeHtml(title)}</span>
        <span class="pm-browse-section-count">${list.length}</span>
      </header>
      <div class="pm-browse-list">${rows}${empty}</div>
      ${toggle}
    </section>`;
}

export function _renderBrowseCard(bs) {
  if (bs.loading) {
    return `<div class="pm-browse-card"><div class="pm-browse-empty">Loading workspace files...</div></div>`;
  }
  if (bs.error) {
    return `<div class="pm-browse-card"><div class="pm-browse-error">${escapeHtml(bs.error)}</div></div>`;
  }
  const view = bs.view === 'grid' ? 'grid' : 'list';
  const query = String(bs.query || '');
  const parts = bs.cwd ? String(bs.cwd).split('/').filter(Boolean) : [];
  const crumbs = [{ label: 'Workspace', path: '' }, ...parts.map((p, i) => ({ label: p, path: parts.slice(0, i + 1).join('/') }))];
  const breadcrumbHtml = crumbs.map((c, i) => {
    const isLast = i === crumbs.length - 1;
    return `<button type="button" class="pm-browse-crumb${isLast ? ' active' : ''}" data-browse-nav="${escapeHtml(c.path)}">${escapeHtml(c.label)}</button>${isLast ? '' : '<span class="pm-browse-sep">›</span>'}`;
  }).join('');
  const dirs = _filterBrowseEntries(bs.dirs, query);
  const files = _filterBrowseEntries(bs.files, query);
  const emptyHtml = !dirs.length && !files.length ? '<div class="pm-browse-empty">No matching files or folders</div>' : '';
  return `
    <div class="pm-browse-card">
      <div class="pm-browse-toolbar">
        <label class="pm-browse-search">
          <span class="pm-browse-search-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg></span>
          <input type="search" data-browse-search value="${escapeHtml(query)}" placeholder="Search files and folders..." autocomplete="off" autocorrect="off" spellcheck="false">
        </label>
        <div class="pm-browse-view-toggle" aria-label="View">
          <button type="button" class="${view === 'grid' ? 'active' : ''}" data-browse-view="grid" aria-label="Grid view">${_browseViewIcon('grid')}</button>
          <button type="button" class="${view === 'list' ? 'active' : ''}" data-browse-view="list" aria-label="List view">${_browseViewIcon('list')}</button>
        </div>
      </div>
      <nav class="pm-browse-breadcrumb" aria-label="Path">${breadcrumbHtml}</nav>
      ${emptyHtml || _browseSectionHtml({ id: 'folders', title: 'Folders', icon: _browseFolderIcon(), entries: dirs, expanded: !!bs.showAllFolders, view, kind: 'dir' })}
      ${emptyHtml ? '' : _browseSectionHtml({ id: 'files', title: 'Files', icon: ICONS.doc, entries: files, expanded: !!bs.showAllFiles, view, kind: 'file' })}
    </div>`;
}
