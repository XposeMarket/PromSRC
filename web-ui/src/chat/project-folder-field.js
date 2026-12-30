// Shared project helpers for desktop + mobile:
// - Optional "Folder" field for every New project form. Suggests folders the
//   connected agents (Codex, Claude Code, ...) already work in. A project linked
//   to a folder holds every agent's chats for that folder.
// - "Move to project" new-project form (name + folder) used by both surfaces.
//
// Exposed as window.__pmProjectFolder so the large legacy page files only need
// a one-line hook instead of importing this module.
import { esc, externalAgentRequest, loadAgentFolders, loadExternalAgents, selectableAgents } from './external-agent-ui.js';

let seq = 0;
const HINT_HERE = 'Chats from any agent working in this folder show up in the project.';
const HINT_THERE = 'Chats in this project work in that folder, on that computer.';

function baseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || String(p || '');
}

/** Where a project is now: a folder here, or `{ computer, folder }` on another computer. */
export const projectFolderValue = (project) => project?.place || project?.workspacePath || '';
/** The same for people. */
export const projectFolderText = (project) => (project?.place ? `${project.place.name || 'Another computer'}: ${project.place.folder}` : String(project?.workspacePath || '').trim());

/** Markup for the optional folder field. `value` pre-fills (editing an existing project). */
export function projectFolderFieldHtml(prefix = 'pm', value = '') {
  const id = `${prefix}-project-folder-${++seq}`;
  const place = value && typeof value === 'object' ? value : null;
  if (place) value = place.folder;
  return `<div class="pm-project-folder" data-project-folder-field>
    <label class="pm-project-folder-label" for="${id}-computer" data-project-computer-label hidden>Computer</label>
    <select id="${id}-computer" class="pm-project-folder-input" data-project-computer hidden>${place ? `<option value="${esc(place.computer)}" selected>${esc(place.name || '')}</option>` : '<option value=""></option>'}</select>
    <label class="pm-project-folder-label" for="${id}">Folder <span data-project-folder-optional${place ? ' hidden' : ''}>optional</span></label>
    <input id="${id}" class="pm-project-folder-input" data-project-folder type="text" autocomplete="off" spellcheck="false" value="${esc(value)}" placeholder="Paste a folder path to link" list="${id}-list" />
    <datalist id="${id}-list"></datalist>
    <div class="pm-project-folder-browse" data-project-folder-browse hidden></div>
    <div class="pm-project-folder-chips" data-project-folder-chips></div>
    <div class="pm-project-folder-access" data-project-folder-access hidden></div>
    <div class="pm-project-folder-hint" data-project-folder-hint>${place ? HINT_THERE : HINT_HERE}</div>
  </div>`;
}

/** Folders the connected agents already use, minus ones linked to a project. */
export async function suggestedProjectFolders(request) {
  // A drawer sheet can belong to a different computer than the open chat.
  // Keep scoped reads out of the foreground agent and folder caches.
  let agents;
  try {
    if (request) agents = (await request('/api/external-agents'))?.agents || [];
    else { await loadExternalAgents(); agents = selectableAgents(); }
  } catch { return []; }
  const seen = new Map();
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent?.selectable || agent.kind === 'contact') continue;
    let list;
    try {
      list = request ? (await request(`/api/external-agents/${encodeURIComponent(agent.id)}/folders`))?.folders
        : await loadAgentFolders(agent.id, { fresh: true });
    } catch { continue; }
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      if (!f?.path || f.projectId) continue;
      const key = String(f.path).replace(/[\\/]+$/, '').toLowerCase();
      if (!seen.has(key)) seen.set(key, { path: f.path, at: Number(f.updatedAt || 0) });
    }
  }
  return [...seen.values()].sort((a, b) => b.at - a.at).map((f) => f.path);
}

/** Fill suggestions into a rendered folder field (no-op if the field is missing). */
export function wireProjectFolderField(root, request) {
  const accessRequest = request || externalAgentRequest;
  const field = root?.querySelector?.('[data-project-folder-field]');
  if (!field || field.dataset.wired) return;
  field.dataset.wired = '1';
  const input = field.querySelector('[data-project-folder]');
  const elsewhere = () => field.querySelector('[data-project-computer]')?.value || '';
  const list = field.querySelector('datalist');
  const chips = field.querySelector('[data-project-folder-chips]');
  chips?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-folder-path]');
    if (!chip || !input) return;
    event.preventDefault();
    event.stopPropagation();
    input.value = chip.getAttribute('data-folder-path') || '';
    for (const c of chips.querySelectorAll('[data-folder-path]')) c.classList.toggle('is-active', c === chip);
    void checkAccess();
  });
  // Folders outside what Prometheus can access need an explicit "Allow access" first,
  // because linking one also opens it to Prometheus's file tools.
  const notice = field.querySelector('[data-project-folder-access]');
  let checkSeq = 0;
  let timer = 0;
  const show = (html) => { if (!notice) return; notice.innerHTML = html; notice.hidden = !html; };
  const render = (access) => {
    if (!access?.path) return show('');
    if (access.allowed && access.revocable) {
      return show(`<span>Every Prometheus chat and agent can read and edit files in this folder.</span><button type="button" class="pm-project-folder-access-btn is-quiet" data-folder-access="revoke">Remove access</button>`);
    }
    if (access.allowed) return show('');
    if (access.grantable) {
      return show(`<span>Outside the folders Prometheus can access. Allowing it lets every Prometheus chat and agent read and edit files there, not only this project.</span><button type="button" class="pm-project-folder-access-btn" data-folder-access="grant">Allow access</button>`);
    }
    return show(`<span class="is-warn">${esc(access.reason || 'This folder can\'t be linked.')}</span>`);
  };
  async function checkAccess() {
    const value = String(input?.value || '').trim();
    const mine = ++checkSeq;
    if (!value || elsewhere()) return show('');
    try {
      const access = await accessRequest(`/api/projects/folder-access?path=${encodeURIComponent(value)}`);
      if (mine === checkSeq && field.isConnected) render(access);
    } catch { if (mine === checkSeq) show(''); }
  }
  input?.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => void checkAccess(), 450); });
  input?.addEventListener('change', () => { clearTimeout(timer); void checkAccess(); });
  notice?.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-folder-access]');
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const revoke = btn.getAttribute('data-folder-access') === 'revoke';
    btn.disabled = true;
    try {
      const value = String(input?.value || '').trim();
      const result = revoke
        ? await accessRequest(`/api/projects/folder-access?path=${encodeURIComponent(value)}`, { method: 'DELETE' })
        : await accessRequest('/api/projects/folder-access', { method: 'POST', body: JSON.stringify({ path: value }) });
      if (result?.error) throw new Error(result.error);
      render(result);
    } catch (error) {
      show(`<span class="is-warn">${esc(error?.message || 'Could not change folder access.')}</span>`);
    }
  });
  const placed = (id) => {
    show('');
    if (chips) chips.hidden = Boolean(id);
    if (input) input.placeholder = id ? 'Choose a folder below, or type its full path' : 'Paste a folder path to link';
    field.querySelector('[data-project-folder-optional]').hidden = Boolean(id);
    const hint = field.querySelector('[data-project-folder-hint]');
    if (hint) hint.textContent = id ? HINT_THERE : HINT_HERE;
  };
  if (elsewhere()) placed(elsewhere());
  void import('./project-place-field.js').then((place) => place.wireProjectPlace(field, accessRequest, placed)).catch(() => { /* a folder here still works */ });
  if (input?.value) void checkAccess();
  void suggestedProjectFolders(request).then((paths) => {
    if (!field.isConnected) return;
    if (list) list.innerHTML = paths.map((p) => `<option value="${esc(p)}"></option>`).join('');
    const top = paths.slice(0, 4);
    // Same folder name in two places ("workspace", "workspace"): show parent/name instead.
    const label = (p) => {
      const name = baseName(p);
      if (top.filter((q) => baseName(q).toLowerCase() === name.toLowerCase()).length < 2) return name;
      const parts = String(p).split(/[\\/]/).filter(Boolean);
      return parts.slice(-2).join('/');
    };
    if (chips) chips.innerHTML = top.map((p) => `<button type="button" class="pm-project-folder-chip" data-folder-path="${esc(p)}" title="${esc(p)}">${esc(label(p))}</button>`).join('');
  });
}

export function readProjectFolder(root) {
  const value = String(root?.querySelector?.('[data-project-folder]')?.value || '').trim();
  const computer = root?.querySelector?.('[data-project-computer]')?.value;
  // Without a folder this is refused, instead of quietly making a project here.
  return computer ? { computer, folder: value } : value || undefined;
}

/**
 * Inline "New project" form for Move to project. `create({ name, workspacePath })`
 * must create the project and move the chat; it throws with a readable message.
 */
export function mountMoveNewProjectForm(container, { create, onCancel, request, prefix = 'pm-move' } = {}) {
  container.innerHTML = `<form class="pm-move-new-project" novalidate>
    <label class="pm-project-folder-label" for="${prefix}-name">Project name</label>
    <input id="${prefix}-name" class="pm-project-folder-input" data-move-name type="text" maxlength="120" autocomplete="off" placeholder="e.g. Mobile app" />
    ${projectFolderFieldHtml(prefix)}
    <div class="pm-move-new-project-error" role="alert" hidden></div>
    <div class="pm-move-new-project-actions">
      <button type="button" class="pm-move-btn" data-move-cancel>Back</button>
      <button type="submit" class="pm-move-btn pm-move-btn-primary" data-move-create>Create and move</button>
    </div>
  </form>`;
  const form = container.querySelector('form');
  const nameInput = container.querySelector('[data-move-name]');
  const error = container.querySelector('.pm-move-new-project-error');
  const submit = container.querySelector('[data-move-create]');
  wireProjectFolderField(container, request);
  container.querySelector('[data-move-cancel]')?.addEventListener('click', (event) => { event.preventDefault(); onCancel?.(); });
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const name = String(nameInput?.value || '').trim();
    if (!name) { error.textContent = 'Enter a project name.'; error.hidden = false; nameInput?.focus(); return; }
    error.hidden = true;
    submit.disabled = true;
    try {
      await create({ name, workspacePath: readProjectFolder(container) });
    } catch (err) {
      submit.disabled = false;
      error.textContent = String(err?.message || err || 'Could not create project.');
      error.hidden = false;
    }
  });
  setTimeout(() => nameInput?.focus({ preventScroll: true }), 0);
}

/**
 * Project list for the desktop Chat/Project picker. ChatPage.js calls this as a bare
 * global (`normalizeDesktopNewChatProjects(data)`) but never defined it, so the
 * picker always said "Projects are unavailable right now." Pinned first, then recent.
 */
export function normalizeDesktopNewChatProjects(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
  return list
    .filter((p) => p && String(p.id || '').trim())
    .map((p) => ({
      id: String(p.id).trim(),
      name: String(p.name || '').trim() || 'Untitled project',
      workspacePath: String(p.workspacePath || ''),
      ...(p.place ? { place: p.place } : {}),
      pinnedAt: Number(p.pinnedAt || 0),
      updatedAt: Number(p.updatedAt || 0),
    }))
    .sort((a, b) => (b.pinnedAt - a.pinnedAt) || (b.updatedAt - a.updatedAt));
}
// Node-based contract tests import this module without a browser, so the globals are optional.
if (typeof window !== 'undefined') {
  if (typeof window.normalizeDesktopNewChatProjects !== 'function') {
    window.normalizeDesktopNewChatProjects = normalizeDesktopNewChatProjects;
  }
  window.__pmProjectFolder = {
    html: projectFolderFieldHtml,
    wire: wireProjectFolderField,
    read: readProjectFolder,
    value: projectFolderValue,
    text: projectFolderText,
    mountMoveNewProjectForm,
  };
}
