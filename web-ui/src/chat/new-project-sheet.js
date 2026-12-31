// New project, in short steps: which computer, new or an existing folder, then its
// name or the folder. The same on the desktop and the phone.
import { buttonHtml, esc, icon, iconButtonHtml, listHtml, openStepSheet, rowHtml } from '../components/step-sheet.js';
import { suggestedProjectFolders } from './project-folder-field.js';

const lastOf = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';
const aboveOf = (path) => { const parts = String(path || '').split(/[\\/]/).filter(Boolean); return parts.slice(-3, -1).join(' / '); };
const plain = (error) => String(error?.message || error || 'It did not work.').replace(/^API \d+: /, '');

/**
 * `request(path, options)` talks to the Prometheus that keeps the project. `computer` is the one
 * already chosen ('' is this one); leave it out to ask. `create({ name, workspacePath })` makes the
 * project when that takes more than the usual request.
 */
export function openNewProjectSheet({ request, hereName = 'This computer', computer, create, onCreated }) {
  const sheet = openStepSheet();
  const { el } = sheet;
  const ask = async (path, body) => {
    const answer = await request(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    if (answer?.error) throw new Error(answer.error);
    return answer;
  };
  let others = [];
  let recent = [];
  let at = { id: computer || '', name: hereName };
  let step = '';
  let name = '';
  let busy = false;
  /** The empty folder that was made there, for when only the project failed. */
  let made = null;

  const where = () => (others.length ? `<button type="button" class="step-at" data-pick="computer" aria-label="Computer: ${esc(at.name)}">${icon('computer')}<span>${esc(at.name)}</span>${icon('down')}</button>` : '');
  const fail = (text = '') => { const line = el.querySelector('[role="alert"]'); if (line) { line.textContent = text; line.hidden = !text; } };
  const alert = '<p class="step-note is-warn" role="alert" hidden></p>';

  function showComputers() {
    step = 'computer';
    const row = (id, title, sub, disabled) => rowHtml({ icon: 'computer', title, sub, disabled, go: { computer: id }, chosen: computer !== undefined || at.chosen ? id === at.id : undefined });
    sheet.show({ title: 'Where?', body: listHtml([row('', hereName, /^This /.test(hereName) ? '' : 'Keeps your chats'), ...others.map((item) => row(item.id, item.name, item.paused ? 'Turned off' : item.online ? '' : 'Offline', item.paused || !item.online))]) });
  }
  function showKinds() {
    step = 'kind';
    // Folders the connected agents work in, on this computer only.
    const known = at.id ? [] : recent.slice(0, 4);
    sheet.show({
      title: 'New project',
      body: `${where()}${listHtml([rowHtml({ icon: 'plus', title: 'Start empty', go: { pick: 'name' } }), rowHtml({ icon: 'folder', title: 'Use an existing folder', go: { pick: 'folder' } })])}
        ${known.length ? `<div class="step-head"><h2>Recent folders</h2></div>${listHtml(known.map((path) => rowHtml({ icon: 'folder', title: lastOf(path), sub: aboveOf(path), go: { recent: path } })))}` : ''}`,
    });
  }
  const goBack = () => { if (!busy) showKinds(); };
  function showName() {
    step = 'name';
    sheet.show({
      title: 'Start empty', back: goBack, focus: 'input',
      body: `<label class="step-label" for="step-project-name">Name</label><input id="step-project-name" class="step-input" data-name maxlength="120" autocomplete="off" enterkeyhint="done" value="${esc(name)}" placeholder="e.g. Mobile app">
        ${at.id ? `<p class="step-note">Its folder is made on ${esc(at.name)}.</p>` : ''}${alert}`,
      foot: `<div class="step-actions">${buttonHtml('Create project', { pick: 'create' }, 'primary', !name.trim())}</div>`,
    });
  }

  // ---- an existing folder ----
  let folder = '';
  let parent = '';
  let usable = false;
  let grant = false;
  let named = false;
  let looks = 0;
  function showFolder(start = '') {
    step = 'folder';
    folder = parent = '';
    usable = grant = named = false;
    sheet.show({
      title: at.id ? `Folder on ${at.name}` : 'Choose a folder', back: goBack,
      body: `<div class="step-path">${iconButtonHtml('up', 'Up one folder', { pick: 'up' })}<input class="step-input" data-path autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" aria-label="Folder path"></div>
        <div class="step-list step-folders" data-folders></div>`,
      foot: `<label class="step-label" for="step-folder-name">Project name</label><input id="step-folder-name" class="step-input" data-name maxlength="120" autocomplete="off" enterkeyhint="done">
        <p class="step-note" data-access hidden></p>${alert}<div class="step-actions">${buttonHtml('Add project', { pick: 'create' }, 'primary', true)}</div>`,
    });
    void look(start);
  }
  const ready = () => {
    for (const input of el.querySelectorAll('input')) input.readOnly = busy;
    const button = el.querySelector('[data-pick="create"]');
    if (!button) return;
    button.disabled = busy || !name.trim() || (step === 'folder' && !usable);
    if (step === 'folder') button.textContent = grant ? 'Allow and add' : 'Add project';
  };
  async function look(path) {
    const mine = ++looks;
    const list = el.querySelector('[data-folders]');
    usable = grant = false;
    ready();
    fail();
    list.setAttribute('aria-busy', 'true');
    if (!list.children.length) list.innerHTML = '<p class="step-note" style="padding:0 16px">Looking…</p>';
    let found;
    try { found = await ask(`/api/computers/${at.id ? encodeURIComponent(at.id) : 'this'}/folders?path=${encodeURIComponent(path)}`); } catch (error) {
      if (mine !== looks || step !== 'folder' || !sheet.open) return;
      // An older Prometheus cannot show its folders. A typed one still works.
      if (!at.id && /^API 404/.test(error?.message)) found = { folder: path, parent: '', home: '', disks: [], folders: [], typed: true };
      else {
        list.removeAttribute('aria-busy');
        if (list.querySelector('.step-note')) list.innerHTML = '';
        fail(plain(error));
        return;
      }
    }
    if (mine !== looks || step !== 'folder' || !sheet.open) return;
    ({ folder, parent } = found);
    list.removeAttribute('aria-busy');
    // Its end is what tells folders apart.
    const shown = el.querySelector('[data-path]');
    shown.value = folder;
    shown.scrollLeft = shown.scrollWidth;
    el.querySelector('[data-pick="up"]').disabled = !parent;
    const disks = parent ? [] : found.disks.filter((disk) => !folder.toLowerCase().startsWith(disk.toLowerCase()));
    const row = (to, title, mark) => rowHtml({ title, mark, go: { folder: to } });
    list.innerHTML = [...found.folders.map((item) => row(item.path, item.name, item.git ? 'Git' : '')), ...disks.map((disk) => row(disk, disk))].join('') || `<p class="step-note" style="padding:0 16px">${found.typed ? 'Type the full path of the folder above.' : 'No folders in here.'}</p>`;
    list.scrollTop = 0;
    // A whole disk or everything of a person is no project.
    usable = found.typed ? Boolean(folder) : Boolean(parent) && folder !== found.home;
    if (!named) { name = usable ? lastOf(folder) : ''; el.querySelector('[data-name]').value = name; }
    const note = el.querySelector('[data-access]');
    note.hidden = true;
    ready();
    if (at.id || !usable) return;
    const access = await ask(`/api/projects/folder-access?path=${encodeURIComponent(folder)}`).catch(() => null);
    if (mine !== looks || step !== 'folder' || !sheet.open || !access) return;
    grant = !access.allowed && access.grantable;
    usable = access.allowed || grant;
    note.textContent = grant ? 'Every Prometheus chat and agent will be able to read and change files in this folder.' : access.allowed ? '' : access.reason || 'This folder cannot be used.';
    note.hidden = !note.textContent;
    ready();
  }

  async function finish() {
    if (busy || !name.trim() || (step === 'folder' && !usable)) return;
    // What it says now is what is made, whatever happens to the fields meanwhile.
    const called = name.trim(), there = at.id;
    let workspacePath = step === 'folder' ? (there ? { computer: there, folder } : folder) : '';
    const opens = step === 'folder' && grant;
    busy = true;
    ready();
    fail();
    try {
      if (opens) await ask('/api/projects/folder-access', { path: workspacePath });
      else if (!workspacePath && there) {
        if (made?.name !== called || made.computer !== there) made = { name: called, ...(await ask(`/api/computers/${encodeURIComponent(there)}/new-folder`, { name: called })) };
        workspacePath = { computer: made.computer, folder: made.folder };
      }
      const wanted = { name: called, ...(workspacePath ? { workspacePath } : {}) };
      const answer = create ? await create(wanted) : await ask('/api/projects', wanted);
      const project = answer?.project || answer;
      if (!create && !project?.id) throw new Error('Prometheus did not return the new project.');
      sheet.close();
      onCreated?.(project);
    } catch (error) {
      busy = false;
      ready();
      fail(plain(error));
    }
  }

  el.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    const { pick, computer: id, folder: to, recent: path } = button.dataset;
    if (id !== undefined) { at = { id, name: others.find((item) => item.id === id)?.name || hereName, chosen: true }; showKinds(); }
    else if (path) showFolder(path);
    else if (to) void look(to);
    else if (pick === 'computer') showComputers();
    else if (pick === 'name') { name = ''; showName(); }
    else if (pick === 'folder') showFolder();
    else if (pick === 'up') void look(parent);
    else if (pick === 'create') void finish();
  });
  el.addEventListener('input', (event) => {
    if (busy) return;
    if (event.target.matches('[data-name]')) { name = event.target.value; named = Boolean(name); ready(); }
    // Until it was looked at, what is typed there is not the chosen folder.
    else if (event.target.matches('[data-path]')) { usable = false; ready(); }
  });
  el.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || busy) return;
    if (event.target.matches('[data-name]')) { event.preventDefault(); void finish(); }
    else if (event.target.matches('[data-path]')) { event.preventDefault(); void look(event.target.value.trim()); }
  });
  el.addEventListener('change', (event) => { if (!busy && event.target.matches('[data-path]') && event.target.value.trim() !== folder) void look(event.target.value.trim()); });

  sheet.show({ title: 'New project', body: '<div class="step-wait"><i></i></div>' });
  void Promise.all([
    // Without other computers, or on an older gateway, this one is the only choice.
    ask('/api/computers').then((data) => { others = (data?.computers || []).filter((item) => item.holdsProjects); }).catch(() => {}),
    Promise.race([suggestedProjectFolders(request).then((paths) => { recent = paths; }), new Promise((resolve) => setTimeout(resolve, 1200))]).catch(() => {}),
  ]).then(() => {
    if (!sheet.open) return;
    if (at.id) at.name = others.find((item) => item.id === at.id)?.name || 'Another computer';
    if (computer === undefined && others.length) showComputers(); else showKinds();
  });
  return sheet;
}
