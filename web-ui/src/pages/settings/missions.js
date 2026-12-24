// Confirm or reject memory suggestions.
import { api } from '../../api.js';

// SettingsPage is an ES module, so an unqualified `addProcessEntry` lookup
// does not fall through to the legacy global in Safari. Keep the existing
// callers safe when the process pane is not mounted yet (and when this page is
// used on mobile).
export function addProcessEntry(...args) {
  const recorder = typeof window !== 'undefined' ? window.addProcessEntry : null;
  if (typeof recorder === 'function') return recorder(...args);
  return undefined;
}

// Approve a memory suggestion shown in the process log
async function confirmMemory(index) {
  const entry = processLogEntries[index];
  if (!entry || entry.type !== 'memory') return;
  const suggestion = entry.extra || {};
  try {
    addProcessEntry('info', 'Saving memory...');
    const res = await api('/api/memory/confirm', { method: 'POST', body: JSON.stringify(suggestion) });
    if (res && res.ok === false) {
      addProcessEntry('error', `Memory save failed: ${res.error || JSON.stringify(res)}`);
      return;
    }
    processLogEntries[index].type = 'result';
    processLogEntries[index].content = `Saved memory: ${String(entry.content).slice(0,200)}`;
    renderProcessLog();
    addProcessEntry('final', 'Memory persisted.');
  } catch (err) {
    addProcessEntry('error', `Failed to save memory: ${err.message}`);
  }
}

function rejectMemory(index) {
  const entry = processLogEntries[index];
  if (!entry || entry.type !== 'memory') return;
  processLogEntries[index].type = 'warn';
  processLogEntries[index].content = 'Memory suggestion rejected.';
  renderProcessLog();
  addProcessEntry('info', 'Memory suggestion rejected by user.');
}

window.confirmMemory = confirmMemory;
window.rejectMemory = rejectMemory;
