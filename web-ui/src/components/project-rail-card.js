// Compact project card for a project chat. Desktop shows it in the right rail
// above Sources (ProjectsPage.js); mobile shows it at the top of the Sources
// sheet's Overview (mobile-sources-panel.js). One place for the project's name,
// linked folder, Instructions (the user's rules) and Notes (CONTEXT.md, kept by Prom).
//
// Pure markup: no DOM or network access, so both surfaces and the node
// regression (scripts/test-project-rail-card.mjs) share it. Each surface handles
// clicks on [data-project-card-action] itself.

const FOLDER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Lines Prom actually wrote. The seeded "# Name" heading and the HTML comment don't count. */
export function projectNotesLineCount(content) {
  return String(content || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s/.test(line)).length;
}

/** Notes row value. `notes` is null while CONTEXT.md is still loading or unavailable. */
export function projectNotesLabel(notes) {
  if (notes == null) return 'Kept by Prom';
  const count = projectNotesLineCount(notes);
  return count ? `Kept by Prom · ${count} line${count === 1 ? '' : 's'}` : 'Kept by Prom · empty';
}

/** Last three folders of a long path, so the rail shows the meaningful end of it. */
export function shortProjectPath(value) {
  const text = String(value || '').trim();
  const sep = text.includes('\\') ? '\\' : '/';
  const parts = text.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…${sep}${parts.slice(-3).join(sep)}` : text;
}

/**
 * @param {{id:string,name?:string,workspacePath?:string,instructions?:string}} project
 * @param {{notes?:string|null, editing?:boolean, menuOpen?:boolean, menu?:boolean, canMove?:boolean, draft?:string, saving?:boolean}} [options]
 *   menu: false hides the ⋯ menu (mobile uses its project settings sheet instead).
 *   draft: textarea text to keep across re-renders while editing.
 */
export function renderProjectRailCard(project, options = {}) {
  if (!project?.id) return '';
  const { notes = null, editing = false, menuOpen = false, menu = true, canMove = false, draft, saving = false } = options;
  const folder = String(project.workspacePath || '').trim();
  const { place } = project;
  const instructions = String(project.instructions || '').trim();
  const firstLine = instructions.split('\n').map((line) => line.trim()).find(Boolean) || '';
  const act = (name) => `data-project-card-action="${name}"`;
  const name = String(project.name || '').trim() || 'Project';

  const head = `<div class="prc-head">${FOLDER_ICON}<b title="${esc(name)}">${esc(name)}</b>${menu
    ? `<button type="button" class="prc-icon" ${act('menu')} aria-label="Project actions" aria-haspopup="menu" aria-expanded="${menuOpen ? 'true' : 'false'}">⋯</button>`
    : ''}</div>`;
  const path = place
    ? `<button type="button" class="prc-path" ${act('change-folder')} title="${esc(place.folder)}">${esc(place.name || 'Another computer')} · ${esc(shortProjectPath(place.folder))}</button>`
    : folder
    ? `<button type="button" class="prc-path" ${act('folder')} title="${esc(folder)}">${esc(shortProjectPath(folder))}</button>`
    : `<button type="button" class="prc-path is-empty" ${act('change-folder')}>No folder linked · Link one</button>`;
  const folderSlot = '<div class="prc-folder" data-project-folder-slot hidden></div>';
  const instructionsBlock = editing
    ? `<div class="prc-edit">
        <div class="prc-edit-top"><span class="prc-k">Instructions</span><small>Every chat here follows these</small></div>
        <textarea class="prc-textarea" data-project-card-instructions rows="6" aria-label="Project instructions" placeholder="Rules every chat in this project follows."${saving ? ' readonly' : ''}>${esc(draft ?? project.instructions ?? '')}</textarea>
        <div class="prc-edit-foot"><small>Prom never edits these</small><div class="prc-btns"><button type="button" class="prc-btn" ${act('cancel-instructions')}>Cancel</button><button type="button" class="prc-btn is-primary" ${act('save-instructions')}${saving ? ' disabled' : ''}>${saving ? 'Saving…' : 'Save'}</button></div></div>
      </div>`
    : `<button type="button" class="prc-row" ${act('instructions')}><span class="prc-k">Instructions</span><span class="prc-v" title="${esc(firstLine)}">${esc(firstLine || 'None yet')}</span><span class="prc-a">${instructions ? 'Edit' : 'Add'}</span></button>`;
  const notesRow = `<button type="button" class="prc-row is-last" ${act('notes')}><span class="prc-k">Notes</span><span class="prc-v">${esc(projectNotesLabel(notes))}</span><span class="prc-a">Open</span></button>`;
  const menuBlock = menu && menuOpen
    ? `<div class="prc-menu" role="menu">${folder ? `<button type="button" role="menuitem" ${act('open-folder')}>Open folder in Files</button>` : ''}${canMove && (folder || place) ? `<button type="button" role="menuitem" ${act('move')}>Move to another computer…</button>` : ''}<button type="button" role="menuitem" ${act('transfer')}>Transfer ownership…</button><button type="button" role="menuitem" ${act('change-folder')}>${folder || place ? 'Change folder…' : 'Link a folder…'}</button>${folder || place ? `<button type="button" role="menuitem" class="is-danger" ${act('unlink-folder')}>Unlink folder</button>` : ''}</div>`
    : '';
  return `<div class="project-rail-card" data-project-id="${esc(project.id)}">${head}${path}${folderSlot}${instructionsBlock}${notesRow}${menuBlock}</div>`;
}
