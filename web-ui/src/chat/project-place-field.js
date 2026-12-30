// The computer a project lives on, for the shared folder field. Shown only once
// another computer was added. Its folders are looked up on that computer.
import { esc } from './external-agent-ui.js';

/** `changed(id)` runs when the owner picks another computer. */
export async function wireProjectPlace(field, request, changed) {
  const select = field.querySelector('[data-project-computer]');
  const input = field.querySelector('[data-project-folder]');
  const browse = field.querySelector('[data-project-folder-browse]');
  if (!select || !input || !browse) return;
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
  select.addEventListener('change', () => { input.value = ''; changed(select.value); void show(); });
  input.addEventListener('change', () => { if (select.value) void show(input.value.trim()); });

  let computers = [];
  try { computers = (await request('/api/computers'))?.computers || []; } catch { /* this gateway has none, or an older version */ }
  if (!field.isConnected) return;
  const chosen = select.value;
  const usable = computers.filter((item) => item.holdsProjects || item.id === chosen);
  if (!usable.length) return;
  select.innerHTML = `<option value="">This computer</option>${usable.map((item) => `<option value="${esc(item.id)}">${esc(item.name)}${item.online ? '' : ' (offline)'}</option>`).join('')}`;
  select.value = usable.some((item) => item.id === chosen) ? chosen : '';
  for (const part of field.querySelectorAll('[data-project-computer], [data-project-computer-label]')) part.hidden = false;
  if (chosen) void show(input.value.trim());
}
