// Settings > Computers on the desktop.
import { api } from '../../api.js';
import { showToast } from '../../utils.js';
import { head, mountComputers } from '../../features/computers/computers-view.js';
import { hereName, openMoveProject } from '../../chat/project-sheets.js';

let page = null;
export function loadComputersPanel() {
  const root = document.getElementById('settings-computers-root');
  if (!root) return;
  if (page) { page.back(); void page.refresh(); return; }
  page = mountComputers(root, {
    request: api, toast: (text, bad) => showToast?.(text, '', bad ? 'error' : 'info'), sessionId: window.currentSessionId || '',
    visible: () => window.settingsTab === 'computers' && root.offsetParent !== null,
    extra: () => ({
      name: hereName,
      // The page has its title already.
      top: (title, buttons, back) => (back ? head(title, buttons, true) : `<div class="step-head"><p>Start chats and projects on your other computers. Memory and schedules stay here.</p>${buttons}</div>`),
      move: (project) => openMoveProject(project, () => page.refresh()),
    }),
  });
}
