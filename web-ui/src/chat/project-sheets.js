// New project and Move to another computer, opened from the desktop app.
import { api } from '../api.js';
import { hasOtherComputers, openMoveProjectSheet } from './move-project-sheet.js';
import { openNewProjectSheet } from './new-project-sheet.js';

export const hereName = /Mac/.test(globalThis.navigator?.platform || '') ? 'This Mac' : 'This PC';

export const openNewProject = (options = {}) => openNewProjectSheet({ request: api, hereName, ...options });
export const openMoveProject = (project, onMoved) => openMoveProjectSheet({
  project, request: api, hereName, onAddComputer: () => window.openSettings?.('computers'),
  onMoved: () => { void window.loadProjects?.(); onMoved?.(); },
});
export const canMoveProjects = () => hasOtherComputers(api);

// The legacy page files are not modules that can import this.
window.__promProjectSheets = { openNewProject };
