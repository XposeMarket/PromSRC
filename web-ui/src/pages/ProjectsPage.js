/**
 * ProjectsPage.js — Projects System
 *
 * Handles:
 *  - Sidebar: Projects tab, project cards, session dropdowns, edit mode
 *  - Right panel: compact project card (name, folder, Instructions, Notes) above Sources
 *  - New Project modal flow + onboarding message
 *  - Project/session deletion with workspace cleanup via API
 *
 * Depends on: api() from api.js, showToast/showConfirm from utils.js,
 *   toggleCanvas() from ChatPage.js, loadChatSessions() from ChatPage.js
 *
 * API surface (all on window.*):
 *   setSidebarTab('projects'), newProject(), confirmNewProject(),
 *   closeNewProjectModal(), toggleProjectsEditMode(),
 *   filterProjects(q), setRightPanelTab(tab),
 *   saveProjectInstructions(), editProjectFolder(), openProjectContextInCanvas()
 */

import { api } from '../api.js';
import { showToast, showConfirm, timeAgo } from '../utils.js';
import { renderProjectRailCard } from '../components/project-rail-card.js';

// ─── State ──────────────────────────────────────────────────────────────────
window.openOwnershipTransfer = async (kind, id, title) => {
  try {
    const { desktopOwnership } = await import('../mobile/mobile-ownership.js');
    await desktopOwnership(kind, id, title, message => showToast(message, 'info'));
  } catch (error) { showToast(error.message || 'Check the transfer status on both computers.', 'error'); }
};
let _projects = [];           // Array<ProjectRecord>
const _expandedProjectIds = new Set();
let _projectsEditMode = false;
let _currentRpTab = 'project'; // 'canvas' | 'project' | 'context'
let _currentProjectSessionId = null; // session currently open in chat
let _pendingProjectName = '';
let _pendingProjectWorkspacePath = '';

function projectPinned(project) {
  return Number(project?.pinnedAt || 0) > 0;
}

function renderProjectStarIcon(filled) {
  return typeof window.SKILL_STAR_ICON === 'function'
    ? window.SKILL_STAR_ICON(Boolean(filled))
    : (filled ? '★' : '☆');
}

// ─── Init ───────────────────────────────────────────────────────────────────
// This page is dynamically imported by the desktop shell.  Dynamic imports can
// resolve after DOMContentLoaded, so listening only for that event leaves the
// project tree visible but inert on some app starts.
function initialiseProjectSidebar() {
  ['projects-list'].forEach((listId) => {
    const list = document.getElementById(listId);
    if (!list || list.dataset.delegatedActions === 'true') return;
    list.dataset.delegatedActions = 'true';
    list.addEventListener('click', (event) => {
      const target = event.target?.closest?.('[data-project-action]');
      if (!target || !list.contains(target)) return;
      const action = String(target.dataset.projectAction || '');
      const projectId = String(target.dataset.projectId || '');
      const sessionId = String(target.dataset.sessionId || '');
      if (!projectId) return;
      if (target.tagName === 'BUTTON') event.stopPropagation();
      if (action === 'toggle') window.toggleProjectCard(projectId);
      else if (action === 'new-session') void window.newProjectSession(projectId);
      else if (action === 'pin-project') void window.toggleProjectPin(projectId, event);
      else if (action === 'transfer-project') void window.openOwnershipTransfer('project', projectId, String(target.dataset.projectName || 'Project'));
      else if (action === 'delete-project') void window.confirmDeleteProject(projectId, String(target.dataset.projectName || ''));
      else if (action === 'open-session' && sessionId) void window.openProjectSession(projectId, sessionId);
      else if (action === 'delete-session' && sessionId) void window.confirmDeleteProjectSession(projectId, sessionId);
    });
  });
}

// Project rows rendered inside the Chats list. Delegated so project ids are
// never compiled into inline handler source (an id with a quote could inject).
function handleProjectRowAction(event) {
  const target = event.target?.closest?.('[data-project-row-action]');
  if (!target) return;
  if (event.type === 'keydown') {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (target.tagName === 'BUTTON') return;
  }
  const action = String(target.dataset.projectRowAction || '');
  const projectId = String(target.dataset.projectId || '');
  if (target.tagName === 'BUTTON' || event.type === 'keydown' || action === 'toggle-priority') {
    event.preventDefault();
    event.stopPropagation();
  }
  if (action === 'toggle-chat-row' && projectId) window.toggleProjectChatRow?.(projectId);
  else if (action === 'new-session' && projectId) void window.newProjectSession?.(projectId);
  else if (action === 'pin-project' && projectId) void window.toggleProjectPin?.(projectId, event);
  else if (action === 'toggle-priority') {
    const toggle = window.togglePriorityProject || globalThis.togglePriorityProject;
    toggle?.({ currentTarget: target, preventDefault() {}, stopPropagation() {} });
  }
}
if (!window.__pmProjectRowActionsBound) {
  window.__pmProjectRowActionsBound = true;
  document.addEventListener('click', handleProjectRowAction);
  document.addEventListener('keydown', handleProjectRowAction);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initialiseProjectSidebar, { once: true });
} else {
  initialiseProjectSidebar();
}
// Projects are also part of the regular Chats stream, so hydrate them even
// when the user never opens the dedicated Projects tab.
setTimeout(() => { void loadProjects(); }, 0);

// ─── API calls ──────────────────────────────────────────────────────────────

async function loadProjects() {
  try {
    const data = await api('/api/projects');
    _projects = Array.isArray(data) ? data : (data.projects || []);
    // The project store is the source of truth for membership.  Tag already
    // hydrated chat stubs too, so the ordinary Chats list never briefly shows
    // a project session while the session API is refreshing.
    const ownership = new Map();
    _projects.forEach((project) => {
      (project.sessions || []).forEach((session) => ownership.set(String(session.id || ''), project));
    });
    let changed = false;
    (window.chatSessions || []).forEach((session) => {
      const owner = ownership.get(String(session?.id || ''));
      if (!owner) return;
      if (session.projectId !== owner.id || session.projectName !== owner.name || session.source !== 'project') {
        session.projectId = owner.id;
        session.projectName = owner.name;
        session.source = 'project';
        changed = true;
      }
    });
    if (changed) window.saveChatSessions?.();
    window.renderSessionsList?.();
    renderProjectsList();
    // The card may have opened before the list arrived (cold load into a project chat).
    const openProjectId = document.body.dataset.projectId;
    if (openProjectId && _railCardLoadingId !== openProjectId) void loadProjectEditors(openProjectId);
  } catch (e) {
    // API not wired yet — silently show empty state
    _projects = [];
    renderProjectsList();
  }
}

window.reorderProjectSidebar = async function(ids, projectId) {
  await api('/api/projects/reorder', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, projectId }),
  });
  await loadProjects();
};

function projectImportedLogo(project) {
  const binding = project?.externalImport;
  if (!binding) return '';
  const sessionLike = { externalImport: { source: binding } };
  return typeof window.renderImportedSourceLogo === 'function' ? window.renderImportedSourceLogo(sessionLike) : '';
}

function renderProjectChatRow({ project, isOpen, pinned, projectTimestamp }, byId) {
  const id = escHtmlLocal(project.id);
  const importedLogo = projectImportedLogo(project);
  const importedClass = importedLogo ? ' imported-project' : '';
  const children = !isOpen ? '' : (project.sessions || []).map((session) => {
    const cached = byId.get(String(session?.id || ''));
    // The project API is a snapshot. Prefer the live local session object so
    // working/unread/preview metadata changes appear in the sidebar without a
    // reload while a project chat is streaming.
    const nested = { ...session, ...(cached || {}), projectId: project.id, projectName: project.name };
    return typeof window.renderChatSessionCard === 'function'
      ? window.renderChatSessionCard(nested, { projectId: project.id, projectNested: true, projectDelete: false })
      : '';
  }).join('');
  const folder = '<span class="project-chat-folder" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l1.7 2h7.3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 9.5h17"/></svg></span>';
  return `<div class="project-chat-group${isOpen ? ' open' : ''}${pinned ? ' pinned-project' : ''}" data-project-chat-group="${id}">
    <div class="job-item chat-session-item project-chat-row${importedClass}" data-project-action="toggle-chat" data-project-id="${id}" role="button" tabindex="0" aria-expanded="${isOpen ? 'true' : 'false'}" data-project-row-action="toggle-chat-row" draggable="true" ondragstart="beginSidebarSessionDrag(event)" ondragover="allowSidebarSessionDrop(event)" ondragleave="leaveSidebarSessionDrop(event)" ondrop="dropSidebarSession(event)" ondragend="endSidebarSessionDrag()">
      <span class="project-chat-top-time" title="Last activity">${timeAgo(projectTimestamp)}</span>
      <button class="project-chat-new-btn" type="button" data-project-row-action="new-session" data-project-id="${id}" title="New chat in project" aria-label="New chat in project">+</button>
      <button class="chat-session-action-btn chat-pin-btn project-chat-pin-btn${pinned ? ' active' : ''}" type="button" data-project-row-action="pin-project" data-project-id="${id}" title="${pinned ? 'Unpin' : 'Pin'} project" aria-label="${pinned ? 'Unpin' : 'Pin'} project">${renderProjectStarIcon(pinned)}</button>
      <div class="job-item-head job-item-head--pinned"><div class="job-item-title-wrap"><div class="job-item-title project-chat-project-title"><span class="project-chat-icon-line">${folder}${importedLogo}</span><span class="project-chat-project-name">${escHtmlLocal(project.name)}</span>${computerTag(project)}</div></div></div>
    </div>
    <div class="project-chat-children"${isOpen ? '' : ' hidden'}>${!isOpen ? '' : children || '<div class="project-empty-session">No chats yet.</div>'}</div>
  </div>`;
}

window.renderProjectChatRows = function({ pinned = false, query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const groups = _projects.filter(project => !q || projectMatchesFilter(project, q)).map(project => {
    const id = String(project.id);
    const isPinned = projectPinned(project);
    const projectTimestamp = projectLastActivity(project);
    return { project, pinned: isPinned, isOpen: _expandedProjectIds.has(id), projectTimestamp };
  }).filter(group => !pinned || group.pinned).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  // One request across expanded groups. Fetching from each closed row made each
  // response redraw the sidebar just to start the next hidden project's request.
  const visible = groups.flatMap(group => group.isOpen ? group.project.sessions || [] : []);
  const byId = new Map();
  if (visible.length) {
    window.ensureSidebarBranchMetadata?.(visible);
    for (const session of window.chatSessions || []) {
      const id = String(session?.id || '');
      if (!byId.has(id)) byId.set(id, session);
    }
  }
  return groups.map(group => renderProjectChatRow(group, byId)).join('');
};

// The bell/priority rail keeps project chats visible as their own groups. The
// project title remains the familiar project row, while its child chats use
// the priority rail's richer Hermes-style session card and are never hidden
// behind the normal expandable tree.
window.renderPriorityProjectGroups = function() {
  return _projects
    .filter((project) => project && (project.sessions || []).length)
    .slice()
    .sort((a, b) => {
      const pinnedDelta = Number(projectPinned(b)) - Number(projectPinned(a));
      return pinnedDelta || projectLastActivity(b) - projectLastActivity(a);
    })
    .map((project) => {
      window.ensureSidebarBranchMetadata?.(project.sessions || []);
      const projectId = escHtmlLocal(project.id);
      const projectName = escHtmlLocal(project.name || 'Untitled project');
      const importedLogo = projectImportedLogo(project);
      const folder = '<span class="project-chat-folder" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l1.7 2h7.3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"></path><path d="M3.5 9.5h17"></path></svg></span>';
      const pinned = projectPinned(project);
      const collapsed = typeof window.isPriorityProjectCollapsed === 'function'
        && window.isPriorityProjectCollapsed(project.id);
      const children = (project.sessions || [])
        .slice()
        .sort((a, b) => projectSessionLastActivity(b) - projectSessionLastActivity(a))
        .map((session) => {
          const cached = Array.isArray(window.chatSessions)
            ? window.chatSessions.find((item) => String(item?.id || '') === String(session?.id || ''))
            : null;
          const nested = { ...session, ...(cached || {}), projectId: project.id, projectName: project.name, source: 'project' };
          return typeof window.renderChatSessionCard === 'function'
            ? window.renderChatSessionCard(nested, { priority: true, projectId: project.id, projectNested: true, projectLabel: project.name, projectDelete: false })
            : '';
        }).join('');
      return `<section class="priority-project-group${collapsed ? ' is-collapsed' : ''}" data-priority-project-id="${projectId}">
        <div class="priority-project-title project-chat-row${importedLogo ? ' imported-project' : ''}" role="button" tabindex="0" aria-expanded="${collapsed ? 'false' : 'true'}" data-project-row-action="toggle-priority" title="${escHtmlLocal(window.__pmProjectFolder?.text(project) || project.externalImport?.sourcePath || project.name)}">
          <div class="priority-project-title-name"><span class="project-chat-icon-line">${folder}${importedLogo}</span><span>${projectName}</span>${computerTag(project)}</div>
          <span class="priority-project-time">${timeAgo(projectLastActivity(project))}</span>
          <button class="project-chat-new-btn priority-project-action" type="button" data-project-row-action="new-session" data-project-id="${projectId}" title="New chat in project" aria-label="New chat in project">+</button>
          <button class="project-chat-pin-btn priority-project-action${pinned ? ' active' : ''}" type="button" data-project-row-action="pin-project" data-project-id="${projectId}" title="${pinned ? 'Unpin' : 'Pin'} project" aria-label="${pinned ? 'Unpin' : 'Pin'} project">${renderProjectStarIcon(pinned)}</button>
        </div>
        <div class="priority-project-children"${collapsed ? ' hidden' : ''}>${children}</div>
      </section>`;
    }).join('');
};

/** The computer a project lives on, when that is not this one. */
function computerTag(project) {
  return project.place ? ` <small class="project-computer-tag">Chats here · Work on ${escHtmlLocal(project.place.name || 'Another computer')}</small>` : '';
}

async function createProjectApi(name, workspacePath = '') {
  return await api('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ...(workspacePath ? { workspacePath } : {}) }),
  });
}

// Chats are kept by default; deleteSessions=true also deletes every chat in the project.
async function deleteProjectApi(projectId, deleteSessions = false) {
  return await api(`/api/projects/${projectId}?deleteSessions=${deleteSessions ? 'true' : 'false'}`, { method: 'DELETE' });
}

async function deleteProjectSessionApi(projectId, sessionId) {
  // This path is the explicit "Delete chat" action, so it also deletes the chat record.
  return await api(`/api/projects/${projectId}/sessions/${sessionId}?deleteChat=true`, { method: 'DELETE' });
}

async function updateProjectInstructionsApi(projectId, instructions) {
  return await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instructions }),
  });
}

async function loadProjectFiles(projectId) {
  try {
    return await api(`/api/projects/${projectId}/files`);
  } catch { return []; }
}

async function uploadProjectFile(projectId, file) {
  // Read file as base64 or text and send as JSON (router expects JSON, not multipart)
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const textExts = new Set(['txt','md','csv','json','js','ts','jsx','tsx','html','htm','css','scss','py','rb','php','java','c','cpp','go','rs','sh','yaml','yml','toml','xml','svg','sql','vue','svelte','log','ini','cfg','conf','graphql']);
    if (textExts.has(ext)) {
      reader.onload = async e => {
        try {
          const result = await api(`/api/projects/${projectId}/files`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: file.name, content: e.target.result }),
          });
          resolve(result);
        } catch (err) { reject(err); }
      };
      reader.onerror = () => reject(new Error('File read failed'));
      reader.readAsText(file);
    } else {
      reader.onload = async e => {
        try {
          const base64 = e.target.result.split(',')[1];
          const result = await api(`/api/projects/${projectId}/files`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: file.name, base64, mimeType: file.type || 'application/octet-stream' }),
          });
          resolve(result);
        } catch (err) { reject(err); }
      };
      reader.onerror = () => reject(new Error('File read failed'));
      reader.readAsDataURL(file);
    }
  });
}

async function deleteProjectFileApi(projectId, fileId) {
  return await api(`/api/projects/${projectId}/files/${fileId}`, { method: 'DELETE' });
}

// ─── Sidebar tab switching ───────────────────────────────────────────────────

// Patch setSidebarTab AFTER DOMContentLoaded so ChatPage.js has already
// defined the original function on window.
window.addEventListener('DOMContentLoaded', () => {
  setTimeout(() => {
    const _orig = window.setSidebarTab;

    window.setSidebarTab = function(tab) {
      // Always deactivate projects button/panel first
      document.getElementById('sidebar-projects-btn')?.classList.remove('active');
      const projPanel = document.getElementById('sidebar-projects');
      if (projPanel) projPanel.style.display = 'none';

      if (tab === 'projects') {
        // Manually deactivate the other two tabs (mirrors what _orig does for jobs/skills)
        document.getElementById('tab-jobs')?.classList.remove('active');
        document.getElementById('tab-skills')?.classList.remove('active');
        const jobsEl = document.getElementById('sidebar-jobs');
        const skillsEl = document.getElementById('sidebar-skills');
        if (jobsEl) jobsEl.style.display = 'none';
        if (skillsEl) skillsEl.style.display = 'none';

        // Activate projects
        document.getElementById('sidebar-projects-btn')?.classList.add('active');
        if (projPanel) projPanel.style.display = 'flex';

        loadProjects();
      } else {
        // Delegate to original for jobs / skills
        if (typeof _orig === 'function') _orig(tab);
      }
    };
  }, 300); // after ChatPage.js has run
});

// ─── Render projects list ────────────────────────────────────────────────────

function renderProjectsList(filter = '') {
  const list = document.getElementById('projects-list');
  if (!list) return;

  const q = filter.toLowerCase();
  const filtered = q
    ? _projects.filter((project) => projectMatchesFilter(project, q))
    : _projects;

  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state">${q ? 'No projects match.' : 'No projects yet.<br>Create your first project.'}</div>`;
    return;
  }

  list.innerHTML = filtered.map(p => renderProjectCard(p, { sidebar: true })).join('');
  list.style.display = 'flex';
}

function projectLastActivity(project) {
  return (project?.sessions || []).reduce((latest, session) => {
    const value = Number(session?.lastMessageAt || session?.updatedAt || session?.createdAt || 0);
    return Math.max(latest, Number.isFinite(value) ? value : 0);
  }, Number(project?.updatedAt || project?.createdAt || 0) || 0);
}

function projectSessionLastActivity(session) {
  const explicit = Number(session?.lastMessageAt || session?.updatedAt || session?.createdAt || 0);
  return Number.isFinite(explicit) ? explicit : 0;
}

function projectMatchesFilter(project, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return String(project?.name || '').toLowerCase().includes(q)
    || (project?.sessions || []).some((session) => String(session?.title || '').toLowerCase().includes(q));
}

function renderProjectCard(p, options = {}) {
  const isOpen = _expandedProjectIds.has(p.id);
  const sessionRows = (p.sessions || [])
    .slice()
    .sort((a, b) => projectSessionLastActivity(b) - projectSessionLastActivity(a))
    .map(s => renderProjectSessionItem(p.id, s, options)).join('');
  const isActiveProject = Boolean(_currentProjectSessionId && (p.sessions || []).find(s => s.id === _currentProjectSessionId));
  const projectClass = options.sidebar ? ' project-sidebar-group' : '';
  const projectRowState = isActiveProject ? ' active' : '';
  const projectPinnedState = projectPinned(p);
  const projectTimestamp = projectLastActivity(p);

  return `
<div class="project-card${projectClass}${isOpen ? ' open' : ''}${isActiveProject ? ' active-project' : ''}"
     id="proj-card-${p.id}">
  <div class="project-card-header${options.sidebar ? ` job-item chat-session-item project-sidebar-row${projectRowState}` : ''}" data-project-action="toggle" data-project-id="${escHtmlLocal(p.id)}" title="${escHtmlLocal(window.__pmProjectFolder?.text(p) || p.externalImport?.sourcePath || p.name)}" role="button" tabindex="0" aria-expanded="${isOpen ? 'true' : 'false'}">
     <div class="project-card-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l1.7 2h7.3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 9.5h17"/></svg></div>
     <div class="job-item-head job-item-head--pinned project-row-content"><div class="job-item-title-wrap"><div class="job-item-title">${escHtmlLocal(p.name)}${computerTag(p)}</div></div></div>
     <span class="project-sidebar-top-time" title="Last activity">${timeAgo(projectTimestamp)}</span>
     <button class="project-card-add-btn" title="New chat in project" data-project-action="new-session" data-project-id="${escHtmlLocal(p.id)}">+</button>
     <button class="project-card-pin-btn${projectPinnedState ? ' active' : ''}" title="${projectPinnedState ? 'Unpin' : 'Pin'} project" aria-label="${projectPinnedState ? 'Unpin' : 'Pin'} project" data-project-action="pin-project" data-project-id="${escHtmlLocal(p.id)}">${renderProjectStarIcon(projectPinnedState)}</button>
     <button class="project-card-delete-btn" title="Delete project" data-project-action="delete-project" data-project-id="${escHtmlLocal(p.id)}" data-project-name="${escHtmlLocal(p.name)}">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
    </button>
  </div>
  <div class="project-sessions-list">
    <button class="project-session-item project-transfer-action" data-project-action="transfer-project" data-project-id="${escHtmlLocal(p.id)}" data-project-name="${escHtmlLocal(p.name)}">Transfer ownership…</button>
    ${sessionRows || '<div class="project-empty-session">No chats yet — click + to start one.</div>'}
  </div>
</div>`;
}

function renderProjectSessionItem(projectId, s, options = {}) {
  const isActive = s.id === _currentProjectSessionId;
  const title = s.title || s.id?.slice(0, 12) || 'Untitled';
  const activity = projectSessionLastActivity(s);
  if (options.sidebar) {
    const cachedSession = Array.isArray(window.chatSessions)
      ? window.chatSessions.find((session) => String(session?.id || '') === String(s?.id || ''))
      : null;
    const nestedSession = {
      ...s,
      ...(cachedSession || {}),
      // Keep a local title when one was just generated by the active turn.
      title: cachedSession?.title || title,
      updatedAt: cachedSession?.updatedAt || s.updatedAt || activity,
      lastMessageAt: Math.max(
        Number(cachedSession?.lastMessageAt || 0),
        Number(s.lastMessageAt || activity || 0),
      ) || activity,
    };
    if (typeof window.renderChatSessionCard === 'function') {
      return window.renderChatSessionCard(nestedSession, { projectId, projectNested: true, projectDelete: true });
    }
  }
  return `
<div class="project-session-item${isActive ? ' active-session' : ''}"
     data-project-action="open-session" data-project-id="${escHtmlLocal(projectId)}" data-session-id="${escHtmlLocal(s.id)}">
  <span class="project-session-dot"></span>
  <span class="project-session-name">${escHtmlLocal(title)}</span>
  <span class="project-session-time">${timeAgo(activity)}</span>
  <button class="project-session-delete-btn" title="Delete session" data-project-action="delete-session" data-project-id="${escHtmlLocal(projectId)}" data-session-id="${escHtmlLocal(s.id)}" data-session-title="${escHtmlLocal(title)}">✕</button>
</div>`;
}

function renderProjectSidebarTree(filter = '') {
  renderProjectsList(filter);
}

function escHtmlLocal(str) {
  return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// ─── Project card toggle ─────────────────────────────────────────────────────

window.toggleProjectCard = function(projectId) {
  if (_expandedProjectIds.has(projectId)) _expandedProjectIds.delete(projectId);
  else _expandedProjectIds.add(projectId);
  renderProjectsList(document.getElementById('project-search')?.value || '');
};

window.toggleProjectChatRow = function(projectId) {
  const id = String(projectId || '');
  if (_expandedProjectIds.has(id)) _expandedProjectIds.delete(id);
  else _expandedProjectIds.add(id);
  window.renderSessionsList?.();
};

window.toggleProjectPin = async function(projectId, event) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const project = _projects.find((item) => String(item?.id || '') === String(projectId || ''));
  if (!project) return;
  const previous = project.pinnedAt;
  const nextPinned = !projectPinned(project);
  project.pinnedAt = nextPinned ? Date.now() : undefined;
  window.renderSessionsList?.();
  try {
    await api(`/api/projects/${encodeURIComponent(project.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: nextPinned }),
    });
    await loadProjects();
  } catch (error) {
    project.pinnedAt = previous;
    window.renderSessionsList?.();
    showToast(error?.message || 'Could not update project pin', 'error');
  }
};

// ─── Edit mode ───────────────────────────────────────────────────────────────

window.toggleProjectsEditMode = function() {
  _projectsEditMode = !_projectsEditMode;
  document.body.classList.toggle('projects-edit-mode', _projectsEditMode);
  const btn = document.getElementById('projects-edit-btn');
  if (btn) {
    btn.textContent = _projectsEditMode ? 'Done' : 'Edit';
    btn.style.color = _projectsEditMode ? 'var(--brand)' : '';
  }
};

window.filterProjects = function(q) {
  renderProjectsList(q);
};

window.filterProjectSidebar = function(q) {
  renderProjectSidebarTree(q);
};

// ─── New Project modal ───────────────────────────────────────────────────────

window.newProject = function() {
  const modal = document.getElementById('new-project-modal');
  if (modal) {
    // The markup starts with inline display:none. Keep the modal functional
    // even if the Projects stylesheet was cached or failed to load.
    modal.classList.add('open');
    modal.style.display = 'flex';
  }
  setTimeout(() => document.getElementById('new-project-name')?.focus(), 100);
};

window.closeNewProjectModal = function() {
  const modal = document.getElementById('new-project-modal');
  if (modal) {
    modal.classList.remove('open');
    modal.style.display = 'none';
  }
  const input = document.getElementById('new-project-name');
  if (input) input.value = '';
  _pendingProjectName = '';
};

window.confirmNewProject = async function() {
  const input = document.getElementById('new-project-name');
  const name = input?.value?.trim();
  if (!name) { input?.focus(); return; }

  _pendingProjectName = name;
  const modal = document.getElementById('new-project-modal');
  if (modal) { modal.classList.remove('open'); modal.style.display = 'none'; }
  document.getElementById('project-directory-modal')?.classList.add('open');
};

window.closeProjectDirectoryModal = function() {
  document.getElementById('project-directory-modal')?.classList.remove('open');
  _pendingProjectWorkspacePath = '';
  if (_pendingProjectName) {
    const input = document.getElementById('new-project-name');
    if (input) input.value = _pendingProjectName;
    window.newProject();
  }
};

function normalisePathForComparison(value) {
  return String(value || '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

function pathIsInside(selectedPath, rootPath) {
  const selected = normalisePathForComparison(selectedPath);
  const root = normalisePathForComparison(rootPath);
  return !!selected && !!root && (selected === root || selected.startsWith(`${root}/`));
}

async function createProjectFromPendingSetup(workspacePath = '') {
  const name = _pendingProjectName;
  if (!name) return;
  document.getElementById('project-directory-modal')?.classList.remove('open');
  document.getElementById('project-directory-permission-modal')?.classList.remove('open');
  try {
    const project = await createProjectApi(name, workspacePath);
    _pendingProjectName = '';
    _pendingProjectWorkspacePath = '';
    const input = document.getElementById('new-project-name');
    if (input) input.value = '';
    showToast(`Project "${name}" created!`);
    await loadProjects();
    _expandedProjectIds.add(project.id);
    renderProjectsList();
    await newProjectSession(project.id);
  } catch (e) {
    showToast('Failed to create project. Make sure the selected directory is allowed.', 'error');
    console.error('createProject error:', e);
  }
}

window.skipProjectDirectory = function() {
  void createProjectFromPendingSetup('');
};

function getSelectedLocalPath(result) {
  if (Array.isArray(result)) return String(result[0] || '').trim();
  if (typeof result === 'string') return result.trim();
  if (result && typeof result === 'object') {
    if (Array.isArray(result.paths)) return String(result.paths[0] || '').trim();
    return String(result.path || result.filePath || '').trim();
  }
  return '';
}

function updateProjectDirectoryPermissionSelection(selected) {
  const value = String(selected || '').trim();
  const pathEl = document.getElementById('project-directory-permission-path');
  const allowButton = document.getElementById('project-directory-permission-allow');
  if (pathEl) pathEl.value = value;
  if (allowButton) allowButton.disabled = !value;
}

async function continueProjectDirectorySetup(value) {
  const selected = String(value || '').trim();
  if (!selected) {
    showToast('Paste or choose a file or folder path first.', 'error');
    return;
  }
  const configured = await api('/api/settings/paths');
  const roots = [configured?.workspace_path, ...(Array.isArray(configured?.allowed_paths) ? configured.allowed_paths : [])];
  if (roots.some((root) => pathIsInside(selected, root))) {
    await createProjectFromPendingSetup(selected);
    return;
  }
  _pendingProjectWorkspacePath = selected;
  const pasteInput = document.getElementById('project-directory-path-input');
  if (pasteInput) pasteInput.value = selected;
  document.getElementById('project-directory-modal')?.classList.remove('open');
  updateProjectDirectoryPermissionSelection(selected);
  document.getElementById('project-directory-permission-modal')?.classList.add('open');
}

window.usePastedProjectDirectory = function() {
  const value = document.getElementById('project-directory-path-input')?.value || '';
  void continueProjectDirectorySetup(value).catch((error) => {
    showToast(error?.message || 'Could not use that project path.', 'error');
    console.error('pasted project path failed:', error);
  });
};

window.updatePastedProjectDirectory = function(value) {
  _pendingProjectWorkspacePath = String(value || '').trim();
  updateProjectDirectoryPermissionSelection(_pendingProjectWorkspacePath);
};

async function selectProjectLocalPath() {
  const bridge = window.prometheusFiles;
  const select = bridge?.selectProjectPath
    || bridge?.selectProjectFolder
    || bridge?.selectCanvasFolder;
  if (typeof select !== 'function') {
    throw new Error('The native File Explorer picker is available only in the Prometheus Desktop app.');
  }
  return await select.call(bridge);
}

window.chooseProjectDirectory = async function() {
  try {
    const result = await selectProjectLocalPath();
    const selected = getSelectedLocalPath(result);
    if (!selected) return;
    await continueProjectDirectorySetup(selected);
  } catch (error) {
    showToast(error?.message || 'Could not open File Explorer to select a project path.', 'error');
    console.error('project directory selection failed:', error);
  }
};

window.closeProjectDirectoryPermissionModal = function() {
  document.getElementById('project-directory-permission-modal')?.classList.remove('open');
  document.getElementById('project-directory-modal')?.classList.add('open');
  _pendingProjectWorkspacePath = '';
  updateProjectDirectoryPermissionSelection('');
};

window.allowProjectDirectory = async function() {
  const selected = String(document.getElementById('project-directory-permission-path')?.value || _pendingProjectWorkspacePath || '').trim();
  if (!selected) {
    showToast('Choose a file or folder before allowing access.', 'error');
    return;
  }
  try {
    const configured = await api('/api/settings/paths');
    const allowed = Array.isArray(configured?.allowed_paths) ? configured.allowed_paths : [];
    await api('/api/settings/paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_path: configured?.workspace_path || '',
        allowed_paths: [...allowed, selected],
        blocked_paths: Array.isArray(configured?.blocked_paths) ? configured.blocked_paths : [],
      }),
    });
    await createProjectFromPendingSetup(selected);
  } catch (error) {
    showToast('Could not add the directory to allowed paths.', 'error');
    console.error('project directory permission failed:', error);
  }
};

// ─── Session management ──────────────────────────────────────────────────────

window.newProjectSession = async function(projectId) {
  try {
    const result = await api(`/api/projects/${projectId}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    await loadProjects();
    await openProjectSession(projectId, result.sessionId);
  } catch (e) {
    showToast('Could not create project session.', 'error');
    console.error(e);
  }
};

window.openProjectSession = async function(projectId, sessionId) {
  if (window.currentMode !== 'chat' && typeof window.setMode === 'function') {
    window.setMode('chat');
  }

  _currentProjectSessionId = sessionId;
  _expandedProjectIds.add(projectId);
  const project = _projects.find((item) => item.id === projectId) || null;

  // Mark body as in-project-session — triggers CSS changes for right panel
  document.body.classList.add('in-project-session');
  document.body.dataset.projectId = projectId;
  document.body.dataset.projectName = project?.name || '';

  // Fetch session history from server, then upsert into chatSessions before switching.
  if (Array.isArray(window.chatSessions)) {
    const existing = window.chatSessions.find(s => s.id === sessionId);
    if (!existing) {
      // Try to load persisted history from the server
      let serverHistory = [];
      let serverTitle = 'New chat';
      try {
        const res = await fetch(`/api/sessions/${sessionId}`);
        const data = await res.json();
        if (data.session) {
          serverHistory = (data.session.history || []).map(m => ({
            role: m.role === 'ai' ? 'assistant' : (m.role || 'user'),
            content: m.content || '',
            timestamp: m.timestamp || Date.now(),
          }));
          serverTitle = data.session.title || 'New chat';
        }
      } catch {}
      window.chatSessions.unshift({
        id: sessionId,
        title: serverTitle,
        history: serverHistory,
        processLog: [],
        source: 'project',
        projectId,
        projectName: project?.name || null,
        canvasProjectRoot: project?.workspacePath || null,
        canvasProjectLabel: project?.name || null,
        automated: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      if (typeof window.saveChatSessions === 'function') window.saveChatSessions();
    } else {
      existing.source = existing.source || 'project';
      existing.projectId = existing.projectId || projectId;
      existing.projectName = project?.name || existing.projectName || null;
      existing.canvasProjectRoot = project?.workspacePath || existing.canvasProjectRoot || null;
      existing.canvasProjectLabel = project?.name || existing.canvasProjectLabel || null;
      existing.automated = false;
      if (typeof window.saveChatSessions === 'function') window.saveChatSessions();
    }
  }
  // Switch to it — syncs history into chat view
  if (typeof window.openSession === 'function') {
    window.openSession(sessionId);
  } else if (typeof window.setAgentSessionId === 'function') {
    window.setAgentSessionId(sessionId);
    if (typeof window.syncActiveChat === 'function') window.syncActiveChat();
  }

  // Re-render sidebar to highlight active session
  renderProjectsList(document.getElementById('project-search')?.value || '');

  // Load project data into right panel editors
  await loadProjectEditors(projectId);

  // A project opens on its own workspace rather than generic chat connectors.
  setRightPanelTab('project');

};

// ─── Deletion ────────────────────────────────────────────────────────────────

window.confirmDeleteProject = async function(projectId, projectName) {
  const chatCount = (_projects.find(p => p.id === projectId)?.sessions || []).length;
  const removeProject = async (deleteSessions) => {
    try {
      await deleteProjectApi(projectId, deleteSessions);
      showToast(deleteSessions
        ? `Project "${projectName}" and its chats deleted.`
        : `Project "${projectName}" deleted. Its chats were kept.`);
      _expandedProjectIds.delete(projectId);
      if (_currentProjectSessionId) {
        const proj = _projects.find(p => p.id === projectId);
        const owned = (proj?.sessions || []).find(s => s.id === _currentProjectSessionId);
        if (owned) {
          _currentProjectSessionId = null;
          document.body.classList.remove('in-project-session');
          delete document.body.dataset.projectId;
          delete document.body.dataset.projectName;
        }
      }
      await loadProjects();
      if (typeof window.loadChatSessions === 'function') window.loadChatSessions();
    } catch (e) {
      showToast('Delete failed.', 'error');
      console.error(e);
    }
  };
  showConfirm(
    `Delete project "${projectName}"? Its chats are kept and move back to Chats. Project files and knowledge in the workspace will be deleted.`,
    () => {
      if (chatCount === 0) return removeProject(false);
      showConfirm(
        `Also delete the ${chatCount} ${chatCount === 1 ? 'chat' : 'chats'} in this project? Their history will be permanently deleted and cannot be undone.`,
        () => removeProject(true),
        () => removeProject(false), // "Keep chats": delete the project, keep its chats.
        { title: 'Delete chats too?', confirmText: 'Delete chats', cancelText: 'Keep chats', danger: true, onDismiss: () => {} } // Dismiss aborts the whole delete.
      );
    },
    null,
    { title: 'Delete Project', confirmText: 'Delete project', danger: true }
  );
};

window.confirmDeleteProjectSession = async function(projectId, sessionId) {
  // Title is looked up from project state, never passed through an inline handler string.
  const sessionTitle = String(_projects.find(p => p.id === projectId)?.sessions?.find(s => s.id === sessionId)?.title || 'this chat');
  showConfirm(
    `Delete chat "${sessionTitle}"? Its history will be permanently deleted and cannot be undone.`,
    async () => {
      try {
        await deleteProjectSessionApi(projectId, sessionId);
        showToast('Session deleted.');
        if (_currentProjectSessionId === sessionId) {
          _currentProjectSessionId = null;
          document.body.classList.remove('in-project-session');
          delete document.body.dataset.projectId;
          delete document.body.dataset.projectName;
        }
        await loadProjects();
      } catch (e) {
        showToast('Delete failed.', 'error');
        console.error(e);
      }
    },
    null,
    { title: 'Delete Chat', confirmText: 'Delete chat', danger: true }
  );
};

// ─── Right panel tabs ────────────────────────────────────────────────────────

window.setRightPanelTab = function(tab) {
  _currentRpTab = tab;
  const canvasPanel = document.getElementById('canvas-panel');
  if (tab === 'canvas') {
    // ChatPage owns the Canvas lifecycle. Calling its explicit open state keeps
    // the normal Canvas button, editor setup, and panel sizing intact.
    if (typeof window.toggleCanvas === 'function') window.toggleCanvas(true);
    else if (canvasPanel) canvasPanel.style.display = 'flex';
    return;
  }
  if (canvasPanel) canvasPanel.style.display = 'none';
};

window.openProjectContextInCanvas = async function() {
  const projectId = _railCard.projectId || document.body.dataset.projectId;
  if (!projectId) return;
  try {
    const data = await api(`/api/projects/${encodeURIComponent(projectId)}/context`);
    const filePath = String(data?.path || '');
    window.setRightPanelTab('canvas');
    // Open the real file so a Canvas save writes CONTEXT.md. Older gateways only send the text.
    if (filePath && typeof window.canvasPresentFile === 'function') {
      await window.canvasPresentFile(filePath, 'CONTEXT.md');
    } else if (typeof window.canvasOpenContent === 'function') {
      window.canvasOpenContent(String(data?.content || ''), 'CONTEXT.md');
    } else {
      showToast('Canvas is not ready yet.', 'error');
    }
  } catch (error) {
    showToast('Could not open CONTEXT.md.', 'error');
    console.error('project context canvas open failed:', error);
  }
};

// ─── Project card (right rail) ───────────────────────────────────────────────
// One compact card above Sources for a project chat: name, linked folder (⋯ menu),
// Instructions (small inline editor) and Notes (CONTEXT.md, opened in Canvas).
// Mobile Sources renders the same card (components/project-rail-card.js).

// savingId / folderSavingId: the project whose Instructions / folder save is in flight.
const _railCard = { projectId: '', editing: false, menuOpen: false, folderOpen: false, notes: null, savingId: '', folderSavingId: '' };
let _railCardLoadingId = '';
const resetRailCard = (projectId) => Object.assign(_railCard, { projectId, editing: false, menuOpen: false, folderOpen: false, notes: null });

function railCardHost() {
  return document.getElementById('project-rail-card-host');
}

function renderRailCard({ focusFolder = false } = {}) {
  const host = railCardHost();
  if (!host) return;
  const project = _projects.find((p) => p.id === _railCard.projectId);
  // Keep unsaved text (and the caret) across re-renders (notes loading, saving state).
  const textarea = host.querySelector('[data-project-card-instructions]');
  const draft = textarea?.value;
  const caret = textarea && document.activeElement === textarea ? [textarea.selectionStart, textarea.selectionEnd] : null;
  const folderDraft = _railCard.folderOpen && host.querySelector('[data-project-folder]') ? window.__pmProjectFolder?.draft(host) : undefined;
  host.innerHTML = project
    ? renderProjectRailCard(project, { notes: _railCard.notes, editing: _railCard.editing, menuOpen: _railCard.menuOpen, draft, saving: _railCard.savingId === project.id })
    : '';
  if (caret) { const next = host.querySelector('[data-project-card-instructions]'); next?.focus(); next?.setSelectionRange(...caret); }
  if (project && _railCard.folderOpen) mountFolderEditor(project, folderDraft, focusFolder);
}

async function loadProjectEditors(projectId) {
  if (!projectId) return;
  // Switch the card first, so a stale card never acts on the previous project.
  if (_railCard.projectId !== projectId) resetRailCard(projectId);
  _railCardLoadingId = projectId;
  try {
    renderRailCard();
    if (!_projects.some((p) => p.id === projectId)) {
      // Not in the cached list yet (cold load, or the chat just moved into this project).
      const fetched = await api(`/api/projects/${encodeURIComponent(projectId)}`).catch(() => null);
      if (fetched?.id !== projectId || _railCard.projectId !== projectId) return;
      const index = _projects.findIndex((p) => p.id === projectId);
      if (index >= 0) _projects[index] = fetched; else _projects.push(fetched);
      renderRailCard();
    }
    const data = await api(`/api/projects/${encodeURIComponent(projectId)}/context`);
    if (_railCard.projectId !== projectId) return;
    _railCard.notes = String(data?.content || '');
    renderRailCard();
  } catch {
    // The Notes row stays "Kept by Prom"; opening it reports the error.
  } finally {
    if (_railCardLoadingId === projectId) _railCardLoadingId = '';
  }
}

window.saveProjectInstructions = async function() {
  const projectId = _railCard.projectId || document.body.dataset.projectId;
  const textarea = railCardHost()?.querySelector('[data-project-card-instructions]');
  if (!projectId || !textarea || _railCard.savingId === projectId) return;
  const val = textarea.value;
  _railCard.savingId = projectId;
  renderRailCard();
  try {
    await updateProjectInstructionsApi(projectId, val);
    const p = _projects.find(p => p.id === projectId);
    if (p) p.instructions = val;
    if (_railCard.projectId === projectId) _railCard.editing = false;
    showToast('Instructions saved.');
  } catch (e) {
    showToast('Save failed.', 'error');
  } finally {
    if (_railCard.savingId === projectId) _railCard.savingId = '';
    if (_railCard.projectId === projectId) renderRailCard();
  }
};

async function saveProjectFolder(projectId, workspacePath) {
  const data = await api(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath }),
  });
  if (data?.error) throw new Error(data.error);
  const project = _projects.find((p) => p.id === projectId);
  // PATCH answers with the saved project; its workspacePath is the resolved folder.
  if (project) { project.workspacePath = String(data?.workspacePath || ''); project.place = data?.place; }
  window.refreshSourcePanel?.();
  return window.__pmProjectFolder?.text(project) || '';
}

// Link, change or unlink the project's folder inside the card.
// Same shared field the mobile project settings sheet uses (chat/project-folder-field.js).
function mountFolderEditor(project, value, focus = false) {
  const slot = railCardHost()?.querySelector('[data-project-folder-slot]');
  const field = window.__pmProjectFolder;
  if (!slot || !field) return;
  const projectId = project.id;
  slot.innerHTML = `${field.html('proj-panel', value ?? field.value(project))}
    <div class="pm-move-new-project-error" role="alert" hidden></div>
    <div class="prc-edit-foot"><small>Clear the path and save to unlink.</small><div class="prc-btns"><button type="button" class="prc-btn" data-folder-cancel>Cancel</button><button type="button" class="prc-btn is-primary" data-folder-save>Save</button></div></div>`;
  slot.hidden = false;
  field.wire(slot);
  const errorEl = slot.querySelector('[role="alert"]');
  const close = () => { _railCard.folderOpen = false; renderRailCard(); };
  slot.querySelector('[data-folder-cancel]').addEventListener('click', close);
  const saveBtn = slot.querySelector('[data-folder-save]');
  // A re-render mid-save remounts the editor; keep Save disabled until the request ends.
  saveBtn.disabled = _railCard.folderSavingId === projectId;
  saveBtn.addEventListener('click', async () => {
    // Never save into a project that is no longer the one on screen.
    if (_railCard.projectId !== projectId) { close(); return; }
    if (_railCard.folderSavingId === projectId) return;
    _railCard.folderSavingId = projectId;
    saveBtn.disabled = true;
    errorEl.hidden = true;
    let failure = '';
    try {
      const linked = await saveProjectFolder(projectId, field.read(slot) || '');
      showToast(linked ? 'Folder linked.' : 'Folder unlinked.');
    } catch (e) {
      failure = e?.message || 'Could not save the folder.';
    } finally {
      if (_railCard.folderSavingId === projectId) _railCard.folderSavingId = '';
    }
    if (_railCard.projectId !== projectId) return;
    if (!failure) { close(); return; }
    const live = railCardHost()?.querySelector('[data-project-folder-slot]');
    const liveError = live?.querySelector('[role="alert"]');
    if (liveError) { liveError.textContent = failure; liveError.hidden = false; }
    const liveSave = live?.querySelector('[data-folder-save]');
    if (liveSave) liveSave.disabled = false;
  });
  if (focus) slot.querySelector('[data-project-folder]')?.focus();
}

window.editProjectFolder = function() {
  if (!_projects.some((p) => p.id === _railCard.projectId)) return;
  _railCard.folderOpen = !_railCard.folderOpen;
  _railCard.menuOpen = false;
  renderRailCard({ focusFolder: _railCard.folderOpen });
};

function unlinkProjectFolder(project) {
  showConfirm(
    'Unlink this folder? Chats stay in the project. The folder keeps whatever access Prometheus has to it.',
    async () => {
      try {
        await saveProjectFolder(project.id, '');
        if (_railCard.projectId === project.id) renderRailCard();
        showToast('Folder unlinked.');
      } catch (e) {
        showToast(e?.message || 'Could not unlink the folder.', 'error');
      }
    },
    null,
    { title: 'Unlink folder', confirmText: 'Unlink', danger: true }
  );
}

async function openProjectFolderInFiles(project) {
  const folder = String(project.workspacePath || '').trim();
  if (!folder) return;
  window.setRightPanelTab('canvas');
  try {
    await window.canvasLoadWorkspaceFiles?.(folder, { expandBrowser: true });
  } catch (error) {
    showToast('Could not open that folder in Files.', 'error');
    console.error('project folder open failed:', error);
  }
}

function focusInstructionsEditor() {
  const textarea = railCardHost()?.querySelector('[data-project-card-instructions]');
  if (!textarea) return;
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

async function handleRailCardAction(action) {
  const project = _projects.find((p) => p.id === _railCard.projectId);
  if (!project) return;
  const hadMenu = _railCard.menuOpen;
  if (action !== 'menu') _railCard.menuOpen = false;
  switch (action) {
    case 'menu':
      _railCard.menuOpen = !_railCard.menuOpen;
      renderRailCard();
      if (_railCard.menuOpen) railCardHost()?.querySelector('.prc-menu button')?.focus();
      return;
    case 'transfer':
      renderRailCard();
      await window.openOwnershipTransfer('project', project.id, project.name);
      return;
    case 'instructions':
      _railCard.editing = true;
      renderRailCard();
      focusInstructionsEditor();
      return;
    case 'cancel-instructions':
      _railCard.editing = false;
      renderRailCard();
      return;
    case 'save-instructions':
      await window.saveProjectInstructions();
      return;
    case 'notes':
      if (hadMenu) renderRailCard();
      await window.openProjectContextInCanvas();
      return;
    case 'folder':
    case 'open-folder':
      if (hadMenu) renderRailCard();
      await openProjectFolderInFiles(project);
      return;
    case 'change-folder':
      window.editProjectFolder();
      return;
    case 'unlink-folder':
      renderRailCard();
      unlinkProjectFolder(project);
      return;
    default:
      if (hadMenu) renderRailCard();
  }
}

document.addEventListener('click', (event) => {
  const host = railCardHost();
  if (!host) return;
  const button = event.target?.closest?.('[data-project-card-action]');
  if (button && host.contains(button)) {
    event.preventDefault();
    void handleRailCardAction(button.dataset.projectCardAction);
    return;
  }
  if (_railCard.menuOpen && !host.contains(event.target)) {
    _railCard.menuOpen = false;
    renderRailCard();
  }
});

document.addEventListener('keydown', (event) => {
  const host = railCardHost();
  if (!host || !host.contains(event.target)) return;
  const inInstructions = event.target.matches?.('[data-project-card-instructions]');
  if (event.key === 'Escape') {
    if (_railCard.menuOpen) {
      _railCard.menuOpen = false;
      renderRailCard();
      host.querySelector('[data-project-card-action="menu"]')?.focus();
      event.preventDefault();
    } else if (inInstructions) {
      void handleRailCardAction('cancel-instructions');
      event.preventDefault();
    }
  } else if (inInstructions && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void window.saveProjectInstructions();
  }
});

// ─── Leave project session (when user clicks a non-project session) ──────────
// Expose a helper that ChatPage.js can call when switching sessions, or
// call it directly from openProjectSession / openSession hooks.

function _maybeClearProjectState(sessionId) {
  const cachedSession = Array.isArray(window.chatSessions)
    ? window.chatSessions.find(s => s.id === sessionId)
    : null;
  if (cachedSession?.projectId) {
    _currentProjectSessionId = sessionId;
    _expandedProjectIds.add(cachedSession.projectId);
    document.body.classList.add('in-project-session');
    document.body.dataset.projectId = cachedSession.projectId;
    document.body.dataset.projectName = cachedSession.projectName || cachedSession.canvasProjectLabel || '';
    void loadProjectEditors(cachedSession.projectId);
    window.setRightPanelTab?.(_currentRpTab === 'canvas' ? 'project' : _currentRpTab);
    return;
  }
  if (!_projects.length) return;

  const ownerProject = _projects.find(p =>
    (p.sessions || []).some(s => s.id === sessionId)
  );
  if (ownerProject) {
    _currentProjectSessionId = sessionId;
    _expandedProjectIds.add(ownerProject.id);
    document.body.classList.add('in-project-session');
    document.body.dataset.projectId = ownerProject.id;
    document.body.dataset.projectName = ownerProject.name || '';
    void loadProjectEditors(ownerProject.id);
    window.setRightPanelTab?.(_currentRpTab === 'canvas' ? 'project' : _currentRpTab);
    return;
  }
  if (!ownerProject) {
    // Not a project session — clear all project UI state
    _currentProjectSessionId = null;
    _currentRpTab = 'project';
    document.body.classList.remove('in-project-session');
    delete document.body.dataset.projectId;
    delete document.body.dataset.projectName;
    window.syncChatTopbarTitle?.();

    // Restore the normal right panel topbar
    const topbar = document.getElementById('right-panel-topbar');
    if (topbar) topbar.style.display = 'flex';

    // Drop the project card; a non-project chat has none.
    resetRailCard('');
    renderRailCard();

    const agentContext = document.getElementById('agent-context-section');
    if (agentContext) agentContext.style.display = '';

    // Ensure canvas panel visibility is restored to its previous state
    // (don't force-open it, just make sure it's not stuck hidden by project tab logic)
    const canvasPanel = document.getElementById('canvas-panel');
    if (canvasPanel && canvasPanel.style.display === 'none') {
      // Only restore if canvas was open before entering project mode
      // Leave it as-is — syncActiveChat() in ChatPage will handle canvas tab state
    }
  }
}
window._maybeClearProjectState = _maybeClearProjectState;

// ─── Expose for external use ─────────────────────────────────────────────────
window.loadProjects = loadProjects;
window.renderProjectsList = renderProjectsList;
window.renderProjectSidebarTree = renderProjectSidebarTree;
