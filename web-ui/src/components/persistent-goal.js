import { PERSISTENT_NOTE, reasoningCapability } from '../reasoning-capabilities.js';

// Mirror persistentDeadline: only explicit task limits, not success criteria or per-retry timings.
export function persistentGoalLimitSeconds(goal) {
  const durations = /(?:^|[.!?;,:\n(\[–—]|\b(?:and|but|then)\b)\s*(?:please\s+)?(?:stop\s+(?:after|in)|(?:task\s+)?time\s+(?:limit|budget)\s*:?)\s*(\d+(?:\.\d+)?)\s*(h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/gi;
  let limit = 86400;
  for (const match of goal.matchAll(durations)) {
    const unit = match[2][0].toLowerCase();
    const seconds = Number(match[1]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    if (seconds >= 1) limit = Math.min(limit, Math.floor(seconds));
  }
  return limit;
}

// Only new goals prompt. No preference is written to the session or to Settings.
export async function confirmPersistentGoal(message, session, request, draftRoute) {
  const goal = /^\/goal\s+([\s\S]+)$/i.exec(message)?.[1]?.trim();
  if (!goal || /^(status|pause|resume|revise|done|clear)\b/i.test(goal)) return;
  const data = draftRoute ? null : await request(`/api/sessions/${encodeURIComponent(session)}/model-route`).catch(() => null);
  const route = draftRoute || data?.chatModelRoute?.effective;
  if (!route || !reasoningCapability(route.providerId, route.model).efforts.includes('persistent')) return;
  const limit = persistentGoalLimitSeconds(goal);
  const useSeconds = limit % 60 !== 0;
  const maximum = useSeconds ? limit : limit / 60;
  const dialog = document.createElement('dialog');
  dialog.className = 'pm-persistent-goal';
  dialog.setAttribute('aria-labelledby', 'persistent-goal-title');
  dialog.innerHTML = `<form method="dialog">
    <strong id="persistent-goal-title">Start goal</strong><div class="goal-task"></div>
    <label><input type="checkbox" name="persistent" checked> Run as Persistent ∞</label>
    <small>${PERSISTENT_NOTE}</small>
    <label>Time limit (${useSeconds ? 'seconds' : 'minutes'})<input type="number" name="limit" inputmode="numeric" min="1" max="${maximum}" value="${maximum}" required></label>
    <footer><button type="button" class="secondary">Cancel</button><button type="submit" class="primary" value="start">Start goal</button></footer>
  </form>`;
  dialog.querySelector('.goal-task').textContent = goal;
  const { persistent, limit: input } = dialog.querySelector('form').elements;
  persistent.onchange = () => { input.disabled = !persistent.checked; };
  dialog.querySelector('button').onclick = () => dialog.close();
  document.body.append(dialog);
  try {
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue !== 'start') return null;
    return { goalPersistent: persistent.checked, goalLimitMinutes: input.valueAsNumber / (useSeconds ? 60 : 1) };
  } finally { dialog.remove(); }
}
