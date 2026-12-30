// The computer a project lives on, for the shared folder field. Shown only once
// another computer was added. Its folders are looked up on that computer.
import { esc } from './external-agent-ui.js';

/** `clear` removes what is shown about a folder here. */
export async function wireProjectPlace(field, request, clear) {
  const select = field.querySelector('[data-project-computer]');
  const input = field.querySelector('[data-project-folder]');
  const browse = field.querySelector('[data-project-folder-browse]');
  if (!select || !input || !browse) return;
  const hint = field.querySelector('[data-project-folder-hint]');
  const [here, placeholder] = [hint?.textContent, input.placeholder];
  const say = () => {
    const there = Boolean(select.value);
    clear();
    for (const part of field.querySelectorAll('[data-project-folder-chips], .pm-project-folder-label span')) part.hidden = there;
    input.placeholder = there ? 'Choose a folder below, or type its full path' : placeholder;
    if (hint) hint.textContent = there ? 'Chats in this project work in that folder, on that computer.' : here;
  };
  say();
  let seq = 0;
  const show = async (folder = '') => {
    const mine = ++seq;
    const id = select.value;
    browse.hidden = !id;
    if (!id) return;
    browse.innerHTML = '<div class="pm-project-folder-hint">Looking there…</div>';
    try {
      const found = await request(`/api/computers/${encodeURIComponent(id)}/folders?path=${encodeURIComponent(folder)}`);
      if (mine !== seq || !field.isConnected) return;
      if (found?.error) throw new Error(found.error);
      const other = found.disks.filter((disk) => !found.folder.toLowerCase().startsWith(disk.toLowerCase()));
      const row = (path, label, mark = '') => `<button type="button" class="pm-project-folder-row" data-there="${esc(path)}"><span>${esc(label)}</span>${mark ? `<small>${mark}</small>` : ''}</button>`;
      browse.innerHTML = `<div class="pm-project-folder-hint">${esc(found.folder)}</div><div class="pm-project-folder-rows">${found.parent ? row(found.parent, '← Back') : ''}${found.folders.map((item) => row(item.path, item.name, item.git ? 'project' : '')).join('')}${found.parent ? '' : other.map((disk) => row(disk, disk)).join('')}</div>`;
    } catch (error) {
      if (mine === seq) browse.innerHTML = `<div class="pm-project-folder-hint is-warn">${esc(error?.message || 'Its folders cannot be shown now. Type the full path instead.')}</div>`;
    }
  };
  browse.addEventListener('click', (event) => {
    const row = event.target.closest('[data-there]');
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    input.value = row.dataset.there;
    void show(row.dataset.there);
  });
  select.addEventListener('change', () => { input.value = ''; say(); void show(); });
  input.addEventListener('change', () => { if (select.value) void show(input.value.trim()); });

  let computers = [];
  try { computers = (await request('/api/computers'))?.computers || []; } catch { /* this gateway has none, or an older version */ }
  if (!field.isConnected) return;
  const chosen = select.value;
  const name = select.selectedOptions[0]?.textContent;
  const usable = computers.filter((item) => item.holdsProjects || item.id === chosen);
  // One that is not in the list now, such as a removed one, stays chosen until the owner changes it.
  if (chosen && !usable.some((item) => item.id === chosen)) usable.push({ id: chosen, name: name || 'Another computer', online: false });
  if (!usable.length) return;
  select.innerHTML = `<option value="">This computer</option>${usable.map((item) => `<option value="${esc(item.id)}">${esc(item.name)}${item.online ? '' : ' (offline)'}</option>`).join('')}`;
  select.value = chosen;
  for (const part of field.querySelectorAll('[data-project-computer], [data-project-computer-label]')) part.hidden = false;
  if (chosen) void show(input.value.trim());
}
