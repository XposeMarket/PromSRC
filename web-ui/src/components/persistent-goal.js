import { PERSISTENT_NOTE, reasoningCapability } from '../reasoning-capabilities.js';

// Only new goals prompt. No preference is written to the session or to Settings.
export async function confirmPersistentGoal(message, session, request, draftRoute) {
  const goal = /^\/goal\s+([\s\S]+)$/i.exec(message)?.[1]?.trim();
  if (!goal || /^(status|pause|resume|revise|done|clear)\b/i.test(goal)) return;
  const data = draftRoute ? null : await request(`/api/sessions/${encodeURIComponent(session)}/model-route`).catch(() => null);
  const route = draftRoute || data?.chatModelRoute?.effective;
  if (!route || !reasoningCapability(route.providerId, route.model).efforts.includes('persistent')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'pm-persistent-goal';
  dialog.setAttribute('aria-labelledby', 'persistent-goal-title');
  dialog.innerHTML = `<form method="dialog">
    <strong id="persistent-goal-title">Start goal</strong><div class="goal-task"></div>
    <label><input type="checkbox" name="persistent" checked> Run as Persistent ∞</label>
    <small>${PERSISTENT_NOTE}</small>
    <label>Time limit (minutes)<input type="number" name="minutes" inputmode="numeric" min="1" max="1440" required></label>
    <footer><button type="button" class="secondary">Cancel</button><button type="submit" class="primary" value="start">Start goal</button></footer>
  </form>`;
  dialog.querySelector('.goal-task').textContent = goal;
  const { persistent, minutes } = dialog.querySelector('form').elements;
  const match = /\b(?:stop after|time limit:?|within)\s*(\d+)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i.exec(goal);
  minutes.value = String(match ? Math.min(1440, Number(match[1]) * (/^h/i.test(match[2]) ? 60 : 1)) : 1440);
  persistent.onchange = () => { minutes.disabled = !persistent.checked; };
  dialog.querySelector('button').onclick = () => dialog.close();
  document.body.append(dialog);
  try {
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue !== 'start') return null;
    return { goalPersistent: persistent.checked, goalLimitMinutes: minutes.valueAsNumber };
  } finally { dialog.remove(); }
}
