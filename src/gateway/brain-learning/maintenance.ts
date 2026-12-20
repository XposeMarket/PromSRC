import { join } from 'node:path';
import { environment, originals } from './intake';
import { review } from './observe';
import { readProfile } from './profile-commit';
import { DAY, Journal } from './journal';

// Every scope, active or not: abandoned admissions become unknown gaps and expired data leaves disk.
export function retain() {
  Journal.maintain(require('../../config/config').getConfig().getConfigDir());
}

export function inspectNow(manual = false) {
  const { root, j } = environment();
  const state = j.view();
  if (state.operations.some((o) => o.state === 'prepared' || o.state === 'committed'))
    require('./gateway').service().reconcile();
  if (state.mode === 'off' || (!manual && j.clock() - state.lastReview < DAY)) return;
  if (!state.enabled.length) return;
  review(j, state.enabled.includes('memory') ? readProfile(join(root, 'USER.md')) : '', originals(root, j));
}
export function startMaintenance() {
  // No wake, legacy Brain runner, job creation or model request. Review after
  // local midnight or first available idle opportunity, never replay missed days.
  const tick = () => {
    try {
      retain();
    } catch {
      /* Storage unavailable: retry on the next tick. */
    }
    try {
      if (new Date().getHours() >= 2) inspectNow();
    } catch {
      /* Missing source or storage: retry on next eligible local tick. */
    }
  };
  const interval = setInterval(tick, 30 * 60 * 1000);
  interval.unref();
  const first = setTimeout(tick, 90000);
  first.unref();
  return () => {
    clearInterval(interval);
    clearTimeout(first);
  };
}
