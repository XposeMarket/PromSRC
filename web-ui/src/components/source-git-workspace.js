// Shared by the desktop dock and the mobile Sources dialog. Hosts own state and navigation.
export function createSourceGitWorkspace({
  api, canvasPresentFile, escHtml, loadCodingDiffRenderer, loadSourcePanelGit, loadSourcePanelRemoteData, showToast, sourcePanelState, sourcePanelWorkspaceFiles,
  host = document.body, isActive = () => true,
}) {
  const hostRoot = () => host;
  function codingDiffWorkspaceElement() {
    return host.querySelector('#coding-diff-workspace');
  }

  function closeCodingWorkspace() {
    codingDiffWorkspaceElement()?.remove();
  }

  function codingDiffFileItems(root = '') {
    const items = sourcePanelWorkspaceFiles();
    const normalizedRoot = String(root || '').replace(/\\/g, '/').toLowerCase();
    return items.filter((item) => !normalizedRoot || String(sourcePanelDiffRoot(item)).replace(/\\/g, '/').toLowerCase() === normalizedRoot);
  }

  function sourcePanelDiffRoot(item) {
    return String(item?.root || item?.file?.repoRoot || sourcePanelState.codingContext?.root || sourcePanelState.gitRoot || '').trim();
  }

  async function loadCodingDiffFile(item, view = 'working') {
    const host = hostRoot().querySelector('#coding-diff-workspace .coding-diff-view');
    const meta = hostRoot().querySelector('#coding-diff-workspace .coding-diff-meta');
    if (!host || !item?.path) return;
    const token = ++sourcePanelState.diffRequestToken;
    host.innerHTML = '<div class="coding-diff-loading">Loading diff…</div>';
    try {
      const params = new URLSearchParams({
        root: sourcePanelDiffRoot(item),
        file: item.path,
        view,
        sessionId: sourcePanelState.activeSessionId || window.activeChatSessionId || '',
      });
      const data = await api(`/api/coding/diff?${params.toString()}`, { timeoutMs: 12000, dedupe: false });
      if (token !== sourcePanelState.diffRequestToken) return;
      const baseline = data?.baselineKind === 'none' ? 'No baseline' : data?.baselineKind === 'turn-snapshot' || data?.baselineKind === 'session-snapshot' ? 'Snapshot' : data?.baselineKind === 'git-index' ? 'Staged' : 'Git working tree';
      if (meta) meta.textContent = `${baseline} · ${data?.insertions || 0} additions · ${data?.deletions || 0} deletions`;
      const { renderUnifiedDiffMarkup } = await loadCodingDiffRenderer();
      if (token !== sourcePanelState.diffRequestToken) return;
      host.innerHTML = renderUnifiedDiffMarkup(data?.diff, { emptyText: data?.baselineKind === 'none' ? 'No comparison baseline is available for this file.' : undefined });
    } catch (error) {
      host.textContent = error?.message || 'Unable to load diff.';
    }
  }

  async function loadCodingWorkspaceTree(root, relativePath, host) {
    if (!host || !root) return;
    host.innerHTML = '<div class="coding-diff-tree-loading">Loading…</div>';
    try {
      const params = new URLSearchParams({ root, depth: '1' });
      if (relativePath) params.set('path', relativePath);
      const data = await api(`/api/coding/tree?${params.toString()}`, { timeoutMs: 10000 });
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      host.innerHTML = entries.length ? entries.map((entry) => entry.type === 'directory'
        ? `<button type="button" class="coding-diff-tree-entry coding-diff-tree-entry--folder" data-coding-tree-folder="${escHtml(entry.path)}"><span aria-hidden="true">›</span><span>${escHtml(entry.name)}</span></button>`
        : `<button type="button" class="coding-diff-tree-entry" data-coding-tree-file="${escHtml(entry.path)}"><span aria-hidden="true">·</span><span>${escHtml(entry.name)}</span></button>`).join('')
        : '<div class="coding-diff-tree-loading">No files in this folder.</div>';
      host.dataset.codingTreePath = relativePath || '';
    } catch (error) {
      host.textContent = error?.message || 'Workspace tree unavailable.';
    }
  }

  async function loadCodingBranches(root, select) {
    if (!root || !select) return;
    try {
      const params = new URLSearchParams({ root, sessionId: sourcePanelState.activeSessionId || window.activeChatSessionId || '' });
      const data = await api(`/api/coding/branches?${params.toString()}`, { timeoutMs: 10000 });
      const branches = Array.isArray(data?.branches) ? data.branches : [];
      select.innerHTML = `<option value="">Branch</option>${branches.map((branch) => `<option value="${escHtml(branch.name)}"${branch.current ? ' selected' : ''}>${escHtml(branch.name)}${branch.current ? ' · current' : ''}</option>`).join('')}`;
    } catch {
      select.innerHTML = '<option value="">Branches unavailable</option>';
    }
  }

  async function loadCodingFileHistory(item, host) {
    if (!host || !item?.file?.repoRoot) {
      if (host) host.innerHTML = '<span class="coding-diff-history-empty">Snapshot-backed file · Git history unavailable</span>';
      return;
    }
    host.innerHTML = '<span class="coding-diff-history-empty">Loading history…</span>';
    try {
      const params = new URLSearchParams({
        root: sourcePanelDiffRoot(item),
        file: item.displayPath || item.file.displayPath || item.path,
        limit: '5',
        sessionId: sourcePanelState.activeSessionId || window.activeChatSessionId || '',
      });
      const data = await api(`/api/coding/history?${params.toString()}`, { timeoutMs: 10000 });
      const history = Array.isArray(data?.history) ? data.history : [];
      host.innerHTML = history.length
        ? history.map((commit) => `<div class="coding-diff-history-row"><span class="coding-diff-history-hash">${escHtml(commit.shortHash || '')}</span><span title="${escHtml(commit.message || '')}">${escHtml(commit.message || 'Commit')}</span></div>`).join('')
        : '<span class="coding-diff-history-empty">No file history yet.</span>';
    } catch {
      host.innerHTML = '<span class="coding-diff-history-empty">File history unavailable.</span>';
    }
  }

  function renderCodingDiffWorkspace(root = '', initialItem = null) {
    if (!isActive()) return;
    const files = codingDiffFileItems(root);
    let selected = initialItem || files[0] || null;
    const existing = codingDiffWorkspaceElement();
    if (existing) existing.remove();
    const overlay = document.createElement('div');
    overlay.id = 'coding-diff-workspace';
    overlay.className = 'coding-diff-workspace';
    const canStage = !!selected?.file?.repoRoot && !['none', 'turn-snapshot', 'session-snapshot'].includes(String(selected?.baselineKind || ''));
    const canCommit = files.some((item) => item?.file?.staged);
    const canBranch = !!root && (files.some((item) => item?.file?.repoRoot) || (sourcePanelState.codingContext?.roots || []).some((item) => String(item?.root || '').toLowerCase() === String(root || '').toLowerCase() && item?.repository?.vcs?.kind === 'git'));
    const rootRepository = (sourcePanelState.codingContext?.roots || []).find((item) => String(item?.root || '').toLowerCase() === String(root || '').toLowerCase())?.repository || {};
    const canRemote = canBranch && Boolean(rootRepository.remoteUrl);
    const canOpenPr = canRemote && rootRepository.provider === 'GitHub';
    overlay.innerHTML = `<div class="coding-diff-backdrop" data-coding-diff-close="true"></div><section class="coding-diff-shell" role="dialog" aria-modal="true" aria-label="Coding workspace">
      <header class="coding-diff-header"><div><strong>Coding workspace</strong><span class="coding-diff-meta">${escHtml(selected ? selected.displayPath : 'No changed files')}</span></div><div class="coding-diff-header-actions">${canBranch ? '<select class="coding-diff-branch-select" data-coding-branch-select aria-label="Switch branch"><option value="">Branch</option></select>' : ''}${selected?.path ? '<button type="button" class="coding-diff-action" data-coding-diff-open-file="true">Open</button>' : ''}${canStage ? `<button type="button" class="coding-diff-action" data-coding-diff-stage="true">${selected.file?.staged ? 'Unstage' : 'Stage'}</button>` : ''}${canCommit ? '<button type="button" class="coding-diff-action" data-coding-diff-commit="true">Commit</button>' : ''}${canBranch ? '<button type="button" class="coding-diff-action" data-coding-diff-branch="true">New branch</button>' : ''}${canRemote ? '<button type="button" class="coding-diff-action" data-coding-diff-pull="true">Pull</button><button type="button" class="coding-diff-action" data-coding-diff-push="true">Push</button>' : ''}${canOpenPr ? '<button type="button" class="coding-diff-action" data-coding-diff-pr="true">Open PR</button>' : ''}<button type="button" class="source-panel-icon-btn" title="Close coding workspace" aria-label="Close coding workspace" data-coding-diff-close="true">×</button></div></header>
      <div class="coding-diff-toolbar"><div class="coding-diff-view-toggle"><button type="button" data-coding-diff-view="working" class="is-active">Working</button><button type="button" data-coding-diff-view="staged">Staged</button><button type="button" data-coding-diff-view="turn">This turn</button></div><span class="coding-diff-root">${escHtml(root || sourcePanelState.codingContext?.root || '')}</span></div>
      <div class="coding-diff-layout"><aside class="coding-diff-files"><div class="coding-diff-tree-title">Workspace</div><div class="coding-diff-tree-list" data-coding-tree-list></div><div class="coding-diff-tree-title coding-diff-tree-title--changes">Changed</div>${files.length ? files.map((item) => `<button type="button" class="coding-diff-file${selected?.path === item.path ? ' is-active' : ''}" data-coding-diff-file-path="${escHtml(item.path)}"><span>${escHtml(item.displayPath)}</span>${String(item.status || '').toLowerCase() !== 'modified' ? `<small>${escHtml(String(item.status || ''))}</small>` : ''}</button>`).join('') : '<div class="source-panel-empty">No changed files in this scope.</div>'}</aside><main class="coding-diff-main"><div class="coding-diff-history" data-coding-history></div><div class="coding-diff-view"></div></main></div>
    </section>`;
    host.appendChild(overlay);
    const treeHost = overlay.querySelector('[data-coding-tree-list]');
    loadCodingWorkspaceTree(root || sourcePanelState.codingContext?.root || '', '', treeHost).catch(() => {});
    loadCodingBranches(root || sourcePanelState.codingContext?.root || '', overlay.querySelector('[data-coding-branch-select]')).catch(() => {});
    loadCodingFileHistory(selected, overlay.querySelector('[data-coding-history]')).catch(() => {});
    const switchBranch = (branchSelect) => {
      if (!branchSelect?.value) return;
      const branch = String(branchSelect.value || '').trim();
      branchSelect.value = '';
      if (!window.confirm(`Switch to “${branch}”? Uncommitted changes may prevent checkout.`)) return;
      api('/api/coding/checkout', { method: 'POST', body: { root: root || sourcePanelState.codingContext?.root || '', branch, confirm: true }, timeoutMs: 30000 })
        .then(() => loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId))
        .then(() => renderCodingDiffWorkspace(root, selected))
        .then(() => showToast?.('Branch switched', branch, 'success', 2600))
        .catch((error) => showToast?.('Checkout failed', error?.message || 'Unable to switch branches.', 'error', 3500));
    };
    overlay.addEventListener('change', (event) => {
      const branchSelect = event.target?.closest?.('[data-coding-branch-select]');
      if (branchSelect) switchBranch(branchSelect);
    });
    overlay.addEventListener('click', (event) => {
      if (event.target?.closest?.('[data-coding-diff-close]')) { closeCodingWorkspace(); return; }
      const openFileButton = event.target?.closest?.('[data-coding-diff-open-file]');
      if (openFileButton && selected?.path && typeof canvasPresentFile === 'function') {
        Promise.resolve(canvasPresentFile(selected.path, selected.displayPath)).catch(() => {});
        return;
      }
      const commitButton = event.target?.closest?.('[data-coding-diff-commit]');
      if (commitButton) {
        const message = window.prompt('Commit message');
        if (!message?.trim() || !window.confirm(`Commit staged changes with “${message.trim()}”?`)) return;
        api('/api/coding/commit', { method: 'POST', body: { root: sourcePanelDiffRoot(selected), message: message.trim(), confirm: true }, timeoutMs: 30000 })
          .then(() => loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId))
          .then(() => showToast?.('Committed', 'Staged changes committed locally.', 'success', 2600))
          .catch((error) => showToast?.('Commit failed', error?.message || 'Unable to commit staged changes.', 'error', 3500));
        return;
      }
      const branchButton = event.target?.closest?.('[data-coding-diff-branch]');
      if (branchButton) {
        const branch = window.prompt('New branch name');
        if (!branch?.trim() || !window.confirm(`Create and switch to “${branch.trim()}”?`)) return;
        api('/api/coding/branch', { method: 'POST', body: { root: sourcePanelDiffRoot(selected), branch: branch.trim(), confirm: true }, timeoutMs: 30000 })
          .then(() => loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId))
          .then(() => renderCodingDiffWorkspace(sourcePanelDiffRoot(selected), selected))
          .then(() => showToast?.('Branch created', branch.trim(), 'success', 2600))
          .catch((error) => showToast?.('Branch failed', error?.message || 'Unable to create branch.', 'error', 3500));
        return;
      }
      const pullButton = event.target?.closest?.('[data-coding-diff-pull]');
      if (pullButton) {
        if (!window.confirm('Pull remote changes with fast-forward only?')) return;
        api('/api/coding/pull', { method: 'POST', body: { root, confirm: true }, timeoutMs: 120000 })
          .then(() => loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId))
          .then(() => showToast?.('Pulled', 'Remote changes updated locally.', 'success', 2600))
          .catch((error) => showToast?.('Pull failed', error?.message || 'Unable to pull remote changes.', 'error', 3500));
        return;
      }
      const pushButton = event.target?.closest?.('[data-coding-diff-push]');
      if (pushButton) {
        if (!window.confirm(`Push branch “${rootRepository.branch || 'current'}” to the configured remote?`)) return;
        api('/api/coding/push', { method: 'POST', body: { root, confirm: true }, timeoutMs: 120000 })
          .then(() => loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId))
          .then(() => showToast?.('Pushed', 'The current branch was pushed.', 'success', 2600))
          .catch((error) => showToast?.('Push failed', error?.message || 'Unable to push the current branch.', 'error', 3500));
        return;
      }
      const prButton = event.target?.closest?.('[data-coding-diff-pr]');
      if (prButton) {
        const title = window.prompt('Pull request title', `Changes from ${rootRepository.branch || 'current branch'}`);
        if (!title?.trim()) return;
        const body = window.prompt('Pull request description (optional)', '') || '';
        const base = rootRepository.defaultBranch || 'main';
        if (!window.confirm(`Create a pull request from “${rootRepository.branch || 'current'}” into “${base}”?`)) return;
        api('/api/coding/pr', { method: 'POST', body: { root, title: title.trim(), body, base, confirm: true }, timeoutMs: 30000 })
          .then((result) => { sourcePanelState.gitRemoteKey = ''; return loadSourcePanelRemoteData(sourcePanelState.activeSessionId || window.activeChatSessionId).then(() => result); })
          .then((result) => showToast?.('Pull request opened', result?.url || 'GitHub pull request created.', 'success', 4000))
          .catch((error) => showToast?.('Pull request failed', error?.message || 'Unable to create pull request.', 'error', 3500));
        return;
      }
      const stageButton = event.target?.closest?.('[data-coding-diff-stage]');
      if (stageButton && selected?.file?.repoRoot) {
        const action = selected.file.staged ? 'unstage' : 'stage';
        if (!window.confirm(`${action === 'stage' ? 'Stage' : 'Unstage'} ${selected.displayPath}?`)) return;
        const endpoint = action === 'stage' ? '/api/coding/stage' : '/api/coding/unstage';
        api(endpoint, { method: 'POST', body: { root: sourcePanelDiffRoot(selected), files: [selected.displayPath], confirm: true }, timeoutMs: 12000 })
          .then(() => loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId))
          .then(() => {
            const refreshed = sourcePanelWorkspaceFiles().find((item) => item.path === selected.path) || selected;
            renderCodingDiffWorkspace(sourcePanelDiffRoot(refreshed), refreshed);
          })
          .catch((error) => showToast?.('Coding action failed', error?.message || 'Unable to update Git staging.', 'error', 3500));
        return;
      }
      const treeFolder = event.target?.closest?.('[data-coding-tree-folder]');
      if (treeFolder) {
        loadCodingWorkspaceTree(root || sourcePanelState.codingContext?.root || '', treeFolder.dataset.codingTreeFolder || '', treeHost).catch(() => {});
        return;
      }
      const treeFile = event.target?.closest?.('[data-coding-tree-file]');
      if (treeFile) {
        const relativePath = treeFile.dataset.codingTreeFile || '';
        const item = files.find((candidate) => candidate.displayPath === relativePath);
        if (item) {
          selected = item;
          const fileButton = Array.from(overlay.querySelectorAll('[data-coding-diff-file-path]')).find((button) => button.dataset.codingDiffFilePath === item.path);
          fileButton?.click();
        } else if (typeof canvasPresentFile === 'function') {
          const absolutePath = root ? `${String(root).replace(/[\\/]+$/, '')}/${relativePath}` : relativePath;
          Promise.resolve(canvasPresentFile(absolutePath, relativePath)).catch(() => {});
        }
        return;
      }
      const fileButton = event.target?.closest?.('[data-coding-diff-file-path]');
      if (fileButton) {
        const item = files.find((candidate) => candidate.path === fileButton.dataset.codingDiffFilePath);
        if (!item) return;
        selected = item;
        const stageAction = overlay.querySelector('[data-coding-diff-stage]');
        if (stageAction) {
          stageAction.textContent = item.file?.staged ? 'Unstage' : 'Stage';
          stageAction.hidden = !item.file?.repoRoot;
        }
        const meta = overlay.querySelector('.coding-diff-meta');
        if (meta) meta.textContent = item.displayPath || item.path;
        loadCodingFileHistory(item, overlay.querySelector('[data-coding-history]')).catch(() => {});
        overlay.querySelectorAll('[data-coding-diff-file-path]').forEach((button) => button.classList.toggle('is-active', button === fileButton));
        loadCodingDiffFile(item, overlay.querySelector('[data-coding-diff-view].is-active')?.dataset?.codingDiffView || 'working').catch(() => {});
        return;
      }
      const viewButton = event.target?.closest?.('[data-coding-diff-view]');
      if (viewButton && selected) {
        overlay.querySelectorAll('[data-coding-diff-view]').forEach((button) => button.classList.toggle('is-active', button === viewButton));
        const activePath = overlay.querySelector('[data-coding-diff-file-path].is-active')?.dataset?.codingDiffFilePath;
        const item = files.find((candidate) => candidate.path === activePath) || selected;
        loadCodingDiffFile(item, viewButton.dataset.codingDiffView || 'working').catch(() => {});
      }
    });
    if (selected) loadCodingDiffFile(selected).catch(() => {});
  }

  function openCodingWorkspace(root = '', item = null) {
    const selectedRoot = String(root || sourcePanelDiffRoot(item) || sourcePanelState.codingContext?.root || '').trim();
    renderCodingDiffWorkspace(selectedRoot, item);
  }
  return { codingDiffWorkspaceElement, closeCodingWorkspace, codingDiffFileItems, sourcePanelDiffRoot, loadCodingDiffFile, loadCodingWorkspaceTree, loadCodingBranches, loadCodingFileHistory, renderCodingDiffWorkspace, openCodingWorkspace };
}
