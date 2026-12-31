// New-chat landing, project picker and session load notices.
import { api } from '../../../api.js';
import { getAgentChoice, onExternalAgentsChange, setAgentChoice } from '../../../chat/external-agent-ui.js';
import { escHtml, showToast } from '../../../utils.js';
import { loadNewChatGlance, glanceTarget } from '../../../chat/new-chat-glance.js';
import { encodeInlineJsString } from '../shared.js';
import { getDesktopSessionLoadState, syncActiveChat } from './session-switch.js';
import { createEmptyChatSession, getChatSessionById, setAgentSessionId } from './session-store.js';
import { getActiveSideChatLink } from './side-chat.js';
import { renderChatMessages } from '../messages/timeline.js';
import { openPrometheusThreadLink } from '../messages/rich-artifacts.js';

export const desktopNewChatContext = {
  projectId: '',
  projectName: '',
  // Another computer the chat will work on. A project says itself where it lives.
  computerId: '',
  computerName: '',
  starting: false,
};
const THIS_COMPUTER = /Mac/.test(globalThis.navigator?.platform || '') ? 'This Mac' : 'This PC';
let otherComputers = [];
// Other agents work only on this computer.
onExternalAgentsChange(() => {
  if (!desktopNewChatContext.computerId || getAgentChoice().id === 'prometheus') return;
  chooseDesktopNewChatComputer();
});
let desktopNewChatContextProjectsRequest = null;
let desktopNewChatContextProjectsCache = [];
let desktopNewChatContextProjectsCacheReady = false;
let desktopNewChatContextProjectsLoad = null;
let desktopNewChatContextDismissBound = false;

export function renderDesktopSessionLoadNotice(session, loadState = getDesktopSessionLoadState(window.activeChatSessionId)) {
  if (!loadState || !['loading', 'error'].includes(loadState.status)) return '';
  const sessionId = String(session?.id || window.activeChatSessionId || '').trim();
  if (!sessionId) return '';
  const title = String(session?.title || 'this chat').trim() || 'this chat';
  const loading = loadState.status === 'loading';
  const message = loadState.message || (loading
    ? 'Retrieving the conversation from Prometheus.'
    : 'Prometheus could not load this chat. Your local copy is still safe.');
  const retry = loading
    ? ''
    : `<button type="button" class="chat-session-load-retry" onclick="retryOpenSession(${encodeInlineJsString(sessionId)})">Retry loading</button>${
      loadState.offerGatewayRestart && typeof window.prometheusGateway?.restart === 'function'
        ? `<button type="button" class="chat-session-load-retry chat-session-load-restart" onclick="restartGatewayForSession(${encodeInlineJsString(sessionId)})">Restart gateway</button>`
        : ''
    }`;
  return `<section class="chat-session-load-notice chat-session-load-notice--${loading ? 'loading' : 'error'}" role="${loading ? 'status' : 'alert'}" aria-live="polite">
    <div class="chat-session-load-icon" aria-hidden="true">${loading ? '↻' : '!'}</div>
    <div class="chat-session-load-copy">
      <strong>${loading ? `Loading “${escHtml(title)}”…` : `Couldn’t load “${escHtml(title)}”`}</strong>
      <span>${escHtml(message)}</span>
    </div>
    ${retry}
  </section>`;
}


const PROJECT_EMPTY_CHAT_PROMPTS = [
  'What are we doing in {project} tonight?',
  'Where should we begin with {project}?',
  'What would move {project} forward right now?',
  'What are we making in {project}?',
  'What needs attention in {project}?',
  'Which thread should we pull in {project}?',
  'What is the next useful step for {project}?',
  'What should we understand, build, or fix in {project}?',
  'How can I help shape {project} today?',
  'What is the most important thing to resolve in {project}?',
];

export function getEmptyProjectChatWelcome() {
  const session = getChatSessionById(window.activeChatSessionId);
  const projectId = String(session?.projectId || document.body?.dataset?.projectId || '').trim();
  if (!projectId) return null;
  const projectName = String(session?.canvasProjectLabel || document.body?.dataset?.projectName || 'this project').trim() || 'this project';
  const seed = `${projectId}:${window.activeChatSessionId || ''}`;
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) hash = ((hash << 5) - hash) + seed.charCodeAt(index) | 0;
  const template = PROJECT_EMPTY_CHAT_PROMPTS[Math.abs(hash) % PROJECT_EMPTY_CHAT_PROMPTS.length];
  return { prompt: template.replace('{project}', projectName) };
}

export function isDesktopNewChatDraft() {
  const chatView = document.getElementById('chat-view');
  if (!chatView?.classList.contains('chat-empty')) return false;
  // The project selector belongs exclusively to the Prometheus landing state
  // that renders the Brain starter cards. Other empty drafts (including chats
  // created from a project/chat action) may briefly look like a generic empty
  // chat before their context attaches, but must never display this selector.
  if (!document.querySelector('#chat-messages > #chat-welcome .pm-glance')) return false;
  if (getEmptyProjectChatWelcome()) return false;
  if (window.sideChatSplitOpen && getActiveSideChatLink()) return false;
  if (String(window.backgroundAgentDetailId || '').trim()) return false;
  return true;
}

function desktopNewChatContextIcon(kind = 'chat') {
  if (kind === 'computer') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
  if (kind === 'folder') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l1.7 2h7.3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 9.5h17"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 3v-3.2a2 2 0 0 1-2-2v-8.8a2 2 0 0 1 2-2z"/></svg>';
}

const DOCK_TRIGGERS = { projects: 'chat-new-context-trigger', computers: 'chat-new-computer-trigger' };

function closeDesktopNewChatContextPopover() {
  const popover = document.getElementById('chat-new-context-popover');
  if (popover) {
    popover.hidden = true;
    popover.dataset.mode = '';
    popover.innerHTML = '';
  }
  for (const id of Object.values(DOCK_TRIGGERS)) document.getElementById(id)?.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('desktop-new-context-popover-open');
  if (desktopNewChatContextDismissBound) {
    document.removeEventListener('pointerdown', handleDesktopNewChatContextOutside, true);
    document.removeEventListener('keydown', handleDesktopNewChatContextKeydown, true);
    desktopNewChatContextDismissBound = false;
  }
}

function handleDesktopNewChatContextOutside(event) {
  const dock = document.getElementById('chat-new-context-dock');
  if (!dock?.contains(event.target)) closeDesktopNewChatContextPopover();
}

function handleDesktopNewChatContextKeydown(event) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeDesktopNewChatContextPopover();
}

function bindDesktopNewChatContextDismiss() {
  if (desktopNewChatContextDismissBound) return;
  document.addEventListener('pointerdown', handleDesktopNewChatContextOutside, true);
  document.addEventListener('keydown', handleDesktopNewChatContextKeydown, true);
  desktopNewChatContextDismissBound = true;
}

export function renderDesktopNewChatContextDock() {
  const dock = document.getElementById('chat-new-context-dock');
  const trigger = document.getElementById('chat-new-context-trigger');
  const label = document.getElementById('chat-new-context-label');
  if (!dock || !trigger || !label) return;
  if (String(window.backgroundAgentDetailId || '').trim()) {
    closeDesktopNewChatContextPopover();
    dock.hidden = true;
    dock.setAttribute('aria-hidden', 'true');
    return;
  }
  if (!isDesktopNewChatDraft()) {
    closeDesktopNewChatContextPopover();
    dock.hidden = true;
    dock.setAttribute('aria-hidden', 'true');
    return;
  }
  dock.hidden = false;
  dock.setAttribute('aria-hidden', 'false');
  const selectedProjectId = String(desktopNewChatContext.projectId || '').trim();
  const icon = dock.querySelector('.chat-new-context-icon');
  if (icon) icon.innerHTML = desktopNewChatContextIcon(selectedProjectId ? 'folder' : 'chat');
  label.textContent = desktopNewChatContext.projectName || 'Chat';
  trigger.setAttribute('aria-label', `Directed chat: ${label.textContent}`);
  const computer = desktopNewChatContext.computerName || THIS_COMPUTER;
  const computerLabel = document.getElementById('chat-new-computer-label');
  if (computerLabel) computerLabel.textContent = computer;
  document.getElementById(DOCK_TRIGGERS.computers)?.setAttribute('aria-label', `Computer: ${computer}`);
  if (!desktopNewChatContextProjectsCacheReady && !desktopNewChatContextProjectsLoad) {
    void loadDesktopNewChatProjects({ preload: true });
  }
}

function renderDesktopNewChatContextProjects(projects = []) {
  const popover = document.getElementById('chat-new-context-popover');
  if (!popover) return;
  // Only what is on the chosen computer, so a project and a computer always fit together.
  const { computerId, computerName } = desktopNewChatContext;
  const there = projects.filter((project) => project?.id && (project.place?.computer || '') === computerId);
  const options = [{ id: '', name: 'Chat' }, ...there];
  popover.dataset.mode = 'projects';
  popover.innerHTML = `
    <div class="chat-new-context-popover-title">Directed chat</div>
    <button type="button" class="chat-new-context-option chat-new-context-new-project" data-desktop-new-project="true">
      <span class="chat-new-context-option-icon" aria-hidden="true">+</span>
      <span class="chat-new-context-option-copy"><strong>New project</strong></span>
      <span class="chat-new-context-option-check" aria-hidden="true">›</span>
    </button>
    ${options.map((project) => {
      const id = String(project.id || '').trim();
      const selected = id === String(desktopNewChatContext.projectId || '').trim();
      return `<button type="button" class="chat-new-context-option" data-desktop-project-id="${escHtml(id)}" aria-selected="${String(selected)}">
        <span class="chat-new-context-option-icon" aria-hidden="true">${desktopNewChatContextIcon(id ? 'folder' : 'chat')}</span>
        <span class="chat-new-context-option-copy"><strong>${escHtml(project.name || 'Chat')}</strong></span>
        <span class="chat-new-context-option-check" aria-hidden="true">${selected ? '✓' : ''}</span>
      </button>`;
    }).join('')}
    ${there.length ? '' : `<div class="chat-new-context-loading">No projects on ${escHtml(computerName || THIS_COMPUTER)} yet.</div>`}`;

  popover.querySelector('[data-desktop-new-project]')?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    renderDesktopNewProjectForm();
  });
  popover.querySelectorAll('[data-desktop-project-id]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const project = projects.find((item) => item.id === button.dataset.desktopProjectId);
      chooseDesktopNewChatProject(project);
      closeDesktopNewChatContextPopover();
      renderDesktopNewChatContextDock();
    });
  });
}

/** The chat starts in that project, on the computer it lives on. Without one the computer stays. */
function chooseDesktopNewChatProject(project) {
  Object.assign(desktopNewChatContext, { projectId: project?.id || '', projectName: project?.name || '' });
  if (project) Object.assign(desktopNewChatContext, { computerId: project.place?.computer || '', computerName: project.place?.name || '' });
}

/** The chat works on that computer, or on this one. A project that lives elsewhere is let go. */
function chooseDesktopNewChatComputer(computer = null) {
  const id = computer?.id || '';
  if (id !== desktopNewChatContext.computerId) chooseDesktopNewChatProject();
  Object.assign(desktopNewChatContext, { computerId: id, computerName: computer?.name || '' });
  if (id && getAgentChoice().id !== 'prometheus') setAgentChoice('prometheus');
  renderDesktopNewChatContextDock();
}

function renderDesktopNewChatComputers(popover, note = '') {
  popover.classList.remove('ea-folder-mode');
  const option = (attribute, icon, name, about, selected) => `<button type="button" class="chat-new-context-option" ${attribute} ${selected === undefined ? '' : `aria-selected="${selected}"`}>
      <span class="chat-new-context-option-icon" aria-hidden="true">${icon}</span>
      <span class="chat-new-context-option-copy"><strong>${escHtml(name)}</strong>${about ? `<small>${escHtml(about)}</small>` : ''}</span>
      <span class="chat-new-context-option-check" aria-hidden="true">${selected ? '✓' : ''}</span>
    </button>`;
  const row = ({ id, name, online = true, paused }) => option(`data-desktop-computer-id="${escHtml(id)}"`, desktopNewChatContextIcon('computer'), name, paused ? 'Paused' : online ? '' : 'Offline', id === desktopNewChatContext.computerId);
  popover.innerHTML = `<div class="chat-new-context-popover-title">Computer</div>
    <div>${[{ id: '', name: THIS_COMPUTER }, ...otherComputers].map(row).join('')}
    ${note ? `<div class="chat-new-context-loading">${escHtml(note)}</div>` : ''}
    ${option('data-desktop-add-computer="true"', '+', 'Add a computer', '', undefined)}</div>`;
  popover.querySelectorAll('[data-desktop-computer-id]').forEach((button) => button.addEventListener('click', (event) => {
    event.stopPropagation();
    closeDesktopNewChatContextPopover();
    chooseDesktopNewChatComputer(otherComputers.find((item) => item.id === button.dataset.desktopComputerId));
  }));
  popover.querySelector('[data-desktop-add-computer]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    closeDesktopNewChatContextPopover();
    window.openSettings?.('computers');
  });
}

/** What is known shows at once; which ones are on right now follows. */
async function showDesktopNewChatComputers(popover) {
  const open = () => !popover.hidden && popover.dataset.mode === 'computers';
  renderDesktopNewChatComputers(popover);
  let note = '';
  try { otherComputers = (await api('/api/computers', { timeoutMs: 8000 }))?.computers || []; } catch { note = 'Your other computers could not be read just now.'; }
  if (open()) renderDesktopNewChatComputers(popover, note);
}

async function loadDesktopNewChatProjects({ preload = false } = {}) {
  const popover = document.getElementById('chat-new-context-popover');
  if (!preload && (!popover || popover.hidden)) return desktopNewChatContextProjectsCache;
  if (!preload && desktopNewChatContextProjectsCacheReady) {
    renderDesktopNewChatContextProjects(desktopNewChatContextProjectsCache);
  } else if (!preload && popover) {
    popover.dataset.mode = 'projects';
    popover.innerHTML = '<div class="chat-new-context-popover-title">Directed chat</div><div class="chat-new-context-loading">Loading projectsΓÇª</div>';
  }
  if (desktopNewChatContextProjectsLoad) return desktopNewChatContextProjectsLoad;
  const request = api('/api/projects');
  desktopNewChatContextProjectsRequest = request;
  const loadPromise = request.then((data) => {
    desktopNewChatContextProjectsCache = normalizeDesktopNewChatProjects(data);
    desktopNewChatContextProjectsCacheReady = true;
    if (popover && !popover.hidden && popover.dataset.mode === 'projects') {
      renderDesktopNewChatContextProjects(desktopNewChatContextProjectsCache);
    }
    return desktopNewChatContextProjectsCache;
  }).catch((error) => {
    if (desktopNewChatContextProjectsRequest === request && popover && !popover.hidden && popover.dataset.mode === 'projects') {
      popover.innerHTML = '<div class="chat-new-context-popover-title">Directed chat</div><div class="chat-new-context-loading">Projects are unavailable right now.</div>';
      console.warn('[desktop project picker] project load failed:', error);
    }
    return desktopNewChatContextProjectsCache;
  }).finally(() => {
    if (desktopNewChatContextProjectsRequest === request) desktopNewChatContextProjectsRequest = null;
    if (desktopNewChatContextProjectsLoad === loadPromise) desktopNewChatContextProjectsLoad = null;
  });
  desktopNewChatContextProjectsLoad = loadPromise;
  return loadPromise;
}

function renderDesktopNewProjectForm() {
  const popover = document.getElementById('chat-new-context-popover');
  if (!popover) return;
  popover.dataset.mode = 'new-project';
  popover.innerHTML = `
    <div class="chat-new-context-popover-title">New project</div>
    <form class="chat-new-project-form">
      <label class="chat-new-project-label" for="chat-new-project-name">Project name</label>
      <input id="chat-new-project-name" class="chat-new-project-input" type="text" maxlength="120" autocomplete="off" placeholder="e.g. Mobile app" />
      ${window.__pmProjectFolder?.html('chat', desktopNewChatContext.computerId ? { computer: desktopNewChatContext.computerId, folder: '', name: desktopNewChatContext.computerName } : '') || ''}
      <div class="chat-new-project-error" role="alert" hidden></div>
      <div class="chat-new-project-actions">
        <button type="button" class="chat-new-project-button chat-new-project-cancel">Cancel</button>
        <button type="submit" class="chat-new-project-button chat-new-project-confirm">Create</button>
      </div>
    </form>`;
  const form = popover.querySelector('.chat-new-project-form');
  const input = popover.querySelector('.chat-new-project-input');
  const error = popover.querySelector('.chat-new-project-error');
  const submitButton = popover.querySelector('.chat-new-project-confirm');
  window.__pmProjectFolder?.wire(popover);
  const setError = (message = '') => {
    if (!error) return;
    error.textContent = message;
    error.hidden = !message;
  };
  popover.querySelector('.chat-new-project-cancel')?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeDesktopNewChatContextPopover();
  });
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const name = String(input?.value || '').trim();
    if (!name) {
      setError('Enter a project name.');
      input?.focus();
      return;
    }
    if (submitButton) submitButton.disabled = true;
    setError('');
    try {
      const created = await api('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, workspacePath: window.__pmProjectFolder?.read(popover) }),
      });
      const project = created?.project || created;
      const projectId = String(project?.id || '').trim();
      if (!projectId) throw new Error('Prometheus did not return the new project.');
      chooseDesktopNewChatProject({ id: projectId, name: String(project?.name || name).trim() || name, place: project?.place });
      desktopNewChatContextProjectsCache = [
        ...desktopNewChatContextProjectsCache.filter((item) => item.id !== projectId),
        { id: projectId, name: desktopNewChatContext.projectName, ...(project?.place ? { place: project.place } : {}) },
      ];
      desktopNewChatContextProjectsCacheReady = true;
      closeDesktopNewChatContextPopover();
      renderDesktopNewChatContextDock();
      await window.loadProjects?.();
      window.showToast?.('Project ready', `${desktopNewChatContext.projectName} will start with your first message.`, 'success', 2200);
    } catch (errorValue) {
      if (submitButton) submitButton.disabled = false;
      setError(String(errorValue?.message || errorValue || 'Could not create project.'));
    }
  });
  setTimeout(() => input?.focus({ preventScroll: true }), 0);
}

function toggleDesktopNewChatContextPopover(event, mode = 'projects') {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  if (!isDesktopNewChatDraft()) return;
  const popover = document.getElementById('chat-new-context-popover');
  const trigger = document.getElementById(DOCK_TRIGGERS[mode]);
  if (!popover || !trigger) return;
  // The project form belongs to the project button.
  const shown = popover.hidden ? '' : popover.dataset.mode === 'computers' ? 'computers' : 'projects';
  if (shown) closeDesktopNewChatContextPopover();
  if (shown === mode) return;
  popover.hidden = false;
  popover.dataset.mode = mode;
  popover.setAttribute('aria-label', mode === 'computers' ? 'Choose a computer' : 'Choose chat project');
  popover.style.setProperty('--pm-context-left', `${Math.max(0, Math.min(trigger.offsetLeft, trigger.parentElement.clientWidth - 240))}px`);
  trigger.setAttribute('aria-expanded', 'true');
  document.body.classList.add('desktop-new-context-popover-open');
  bindDesktopNewChatContextDismiss();
  if (mode === 'computers') void showDesktopNewChatComputers(popover);
  else void loadDesktopNewChatProjects();
}

export function resetDesktopNewChatContext() {
  Object.assign(desktopNewChatContext, { projectId: '', projectName: '', computerId: '', computerName: '' });
  closeDesktopNewChatContextPopover();
}

/** Makes the new chat where the pickers say, before anything is sent in it. False when it could not be, or is being made. */
export async function startDesktopNewChat() {
  if (!(desktopNewChatContext.projectId || desktopNewChatContext.computerId) || !isDesktopNewChatDraft()) return true;
  if (desktopNewChatContext.starting) return false;
  desktopNewChatContext.starting = true;
  try {
    await beginDesktopProjectChatSession();
    return true;
  } catch (error) {
    showToast(desktopNewChatContext.projectId ? 'Could not open project' : 'Could not start a chat there', error?.message || String(error), 'error');
    return false;
  } finally {
    desktopNewChatContext.starting = false;
  }
}

async function beginDesktopProjectChatSession() {
  const projectId = String(desktopNewChatContext.projectId || '').trim();
  const projectName = String(desktopNewChatContext.projectName || '').trim();
  const { computerId } = desktopNewChatContext;
  if (!projectId && !computerId) return null;
  const result = await api(projectId ? `/api/projects/${encodeURIComponent(projectId)}/sessions` : '/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectId ? { title: 'New Chat', isOnboarding: false } : { computer: computerId, channel: 'web' }),
  });
  const sessionId = String(result?.sessionId || result?.session?.id || '').trim();
  if (!sessionId) throw new Error('It did not return a chat session.');

  if (!projectId) {
    if (result.session?.computer !== computerId) throw new Error('Restart Prometheus first. It is still running an older version.');
    window.chatSessions.unshift({ ...createEmptyChatSession(sessionId), computerName: result.session.computerName || desktopNewChatContext.computerName });
    window.activeChatSessionId = sessionId;
    setAgentSessionId(sessionId);
    syncActiveChat();
    resetDesktopNewChatContext();
    return getChatSessionById(sessionId);
  }
  if (typeof window.loadProjects === 'function') await window.loadProjects();
  if (typeof window.openProjectSession === 'function') {
    await window.openProjectSession(projectId, sessionId);
  } else {
    const session = getChatSessionById(sessionId) || createEmptyChatSession(sessionId);
    if (!getChatSessionById(sessionId)) window.chatSessions.unshift(session);
    Object.assign(session, {
      source: 'project',
      channel: 'web',
      projectId,
      projectName,
      canvasProjectLabel: projectName || null,
    });
    window.activeChatSessionId = sessionId;
    setAgentSessionId(sessionId);
    syncActiveChat();
  }
  resetDesktopNewChatContext();
  return getChatSessionById(sessionId);
}

// New-chat landing (F2): rows open Tasks; data refreshes each time a new chat renders (30s cache).
function openNewChatGlanceTarget(event) {
  const sid = event.target?.closest?.('[data-glance-session]')?.dataset.glanceSession;
  if (sid) return openPrometheusThreadLink(sid);
  if (glanceTarget(event) && typeof window.setMode === 'function') window.setMode('bgtasks');
}
window.openNewChatGlanceTarget = openNewChatGlanceTarget;

export function refreshNewChatGlance() {
  loadNewChatGlance((url) => api(url, { timeoutMs: 8000 })).then((changed) => {
    if (changed && document.querySelector('#chat-welcome .pm-glance')) renderChatMessages();
  }).catch(() => {});
}
window.toggleDesktopNewChatContextPopover = toggleDesktopNewChatContextPopover;
window.closeDesktopNewChatContextPopover = closeDesktopNewChatContextPopover;
