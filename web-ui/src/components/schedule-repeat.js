/**
 * schedule-repeat.js — the "Repeat" field shared by the desktop and mobile
 * schedule editors. Pure functions (no DOM), so both surfaces map a saved job
 * to the same form state and the same save body, and a node test can cover it.
 *
 * Save-body rules (each fixes a real data bug):
 *   - An edit that leaves Repeat untouched sends no schedule at all, so the
 *     server keeps the job's cron, run time and timezone exactly as they were.
 *   - "One time" saves a run_at, never a cron; an ISO date is not a cron.
 *   - Custom text that is not cron goes to the server's plain-English parser.
 *   - There is no "manual only" choice: the scheduler has no such mode. A paused
 *     schedule still runs from Run Now, so pausing is the manual-only setting.
 */

export const SCHEDULE_REPEAT_OPTIONS = [
  ['*/15 * * * *', 'Every 15 minutes'],
  ['*/30 * * * *', 'Every 30 minutes'],
  ['0 * * * *', 'Every hour'],
  ['0 */3 * * *', 'Every 3 hours'],
  ['0 */6 * * *', 'Every 6 hours'],
  ['0 */8 * * *', 'Every 8 hours'],
  ['0 */12 * * *', 'Every 12 hours'],
  ['daily', 'Every day at…'],
  ['weekday', 'Weekdays at…'],
  ['weekly', 'Every week on…'],
  ['every48', 'Every other day at…'],
  ['once', 'One time on…'],
  ['custom', 'Custom (cron or plain English)'],
];

export const SCHEDULE_WEEKDAYS = [
  ['0', 'Sunday'], ['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'],
  ['4', 'Thursday'], ['5', 'Friday'], ['6', 'Saturday'],
];

const FIXED_CRONS = new Set(SCHEDULE_REPEAT_OPTIONS.map(([value]) => value).filter((value) => value.includes(' ')));
const pad2 = (value) => String(value).padStart(2, '0');

/** Which extra inputs a Repeat choice needs. */
export function scheduleRepeatNeeds(repeat) {
  return {
    time: ['daily', 'weekday', 'weekly', 'every48'].includes(repeat),
    day: repeat === 'weekly',
    once: repeat === 'once',
    custom: repeat === 'custom',
  };
}

/** ISO instant -> value for <input type="datetime-local"> in the viewer's local time. */
export function isoToLocalInput(iso) {
  const date = new Date(String(iso || ''));
  if (!Number.isFinite(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Form state for a saved job (or a new one when job is null). */
export function scheduleRepeatStateFromJob(job) {
  const state = { repeat: 'daily', time: '09:00', day: '1', runAtLocal: '', pattern: '' };
  if (!job) return state;
  const runAt = job.run_at || job.runAt;
  if (runAt) {
    state.repeat = 'once';
    state.runAtLocal = isoToLocalInput(runAt);
    return state;
  }
  const cron = String(job.cron ?? job.schedule ?? '').trim().replace(/\s+/g, ' ');
  if (!cron) return state;
  if (FIXED_CRONS.has(cron)) {
    state.repeat = cron;
    return state;
  }
  const timed = cron.match(/^(\d{1,2}) (\d{1,2}) (\*|\*\/2) \* (\*|1-5|[0-6])$/);
  if (timed && Number(timed[1]) < 60 && Number(timed[2]) < 24) {
    const [, minute, hour, dom, dow] = timed;
    let repeat = '';
    if (dom === '*/2' && dow === '*') repeat = 'every48';
    else if (dom === '*' && dow === '*') repeat = 'daily';
    else if (dom === '*' && dow === '1-5') repeat = 'weekday';
    else if (dom === '*' && /^[0-6]$/.test(dow)) repeat = 'weekly';
    if (repeat) {
      state.repeat = repeat;
      state.time = `${pad2(hour)}:${pad2(minute)}`;
      if (repeat === 'weekly') state.day = dow;
      return state;
    }
  }
  state.repeat = 'custom';
  state.pattern = cron;
  return state;
}

/** Stable key used to tell whether the user changed Repeat at all. */
export function scheduleRepeatKey(state) {
  const s = state || {};
  const needs = scheduleRepeatNeeds(s.repeat);
  return JSON.stringify([
    s.repeat,
    needs.time ? s.time : '',
    needs.day ? s.day : '',
    needs.once ? s.runAtLocal : '',
    needs.custom ? String(s.pattern || '').trim() : '',
  ]);
}

/** Mirror of the server cron check so obvious mistakes are caught before Save. */
export function cronFieldProblem(pattern) {
  const fields = String(pattern || '').trim().split(/\s+/).filter(Boolean);
  if (fields.length < 5 || fields.length > 6) return `Cron needs 5 fields (minute hour day month weekday), got ${fields.length}.`;
  const bad = fields.find((field) => !/^[\d*\/,\-?LW#A-Za-z]+$/.test(field));
  return bad ? `Invalid cron field "${bad}".` : '';
}

function parseTime(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  const hour = match ? Number(match[1]) : NaN;
  const minute = match ? Number(match[2]) : NaN;
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) return null;
  return { hour, minute };
}

/**
 * Body fields for POST/PUT /api/schedules from the Repeat state.
 * Returns { ok: true, fields } or { ok: false, error }.
 * Pass `original` (the state the editor opened with) for edits: an unchanged
 * Repeat returns empty fields so the job's schedule and timezone stay untouched.
 */
export function scheduleRepeatBody(state, { original = null, now = Date.now() } = {}) {
  const s = state || {};
  if (original && scheduleRepeatKey(s) === scheduleRepeatKey(original)) return { ok: true, fields: {} };
  const needs = scheduleRepeatNeeds(s.repeat);
  if (needs.once) {
    const date = new Date(String(s.runAtLocal || ''));
    if (!s.runAtLocal || !Number.isFinite(date.getTime())) return { ok: false, error: 'Pick a date and time for the one-time run.' };
    if (date.getTime() <= now) return { ok: false, error: 'Pick a date and time in the future.' };
    return { ok: true, fields: { schedule: { kind: 'one-shot', run_at: date.toISOString() } } };
  }
  if (needs.custom) {
    const text = String(s.pattern || '').trim();
    if (!text) return { ok: false, error: 'Enter a cron expression or a plain-English schedule.' };
    if (/^[\d*?]/.test(text)) {
      const problem = cronFieldProblem(text);
      return problem ? { ok: false, error: problem } : { ok: true, fields: { pattern: text } };
    }
    return { ok: true, fields: { schedule: { text } } };
  }
  if (needs.time) {
    const time = parseTime(s.time);
    if (!time) return { ok: false, error: 'Pick a time of day.' };
    const { hour, minute } = time;
    if (s.repeat === 'weekday') return { ok: true, fields: { pattern: `${minute} ${hour} * * 1-5` } };
    if (s.repeat === 'every48') return { ok: true, fields: { pattern: `${minute} ${hour} */2 * *` } };
    if (s.repeat === 'weekly') {
      const day = String(s.day ?? '');
      if (!/^[0-6]$/.test(day)) return { ok: false, error: 'Pick a day of the week.' };
      return { ok: true, fields: { pattern: `${minute} ${hour} * * ${day}` } };
    }
    return { ok: true, fields: { pattern: `${minute} ${hour} * * *` } };
  }
  if (FIXED_CRONS.has(s.repeat)) return { ok: true, fields: { pattern: s.repeat } };
  return { ok: false, error: 'Pick how often this schedule repeats.' };
}

/** Short plain-English hint for the timezone line under Repeat. */
export function scheduleTimezoneHint(state, timezone) {
  if (scheduleRepeatNeeds(state?.repeat).once) return 'Date and time are in your local time.';
  return timezone ? `Times are in ${timezone}.` : '';
}
