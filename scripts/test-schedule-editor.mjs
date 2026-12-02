#!/usr/bin/env node
// Schedule editor regressions (desktop modal + mobile editor share components/schedule-repeat.js).
// Covers the Dec 2 2026 audit bugs: "manual only" silently saved as daily 9 AM, one-time jobs could not
// be edited (desktop) or became hourly (mobile), every save rewrote the timezone, prompts were cut to
// 2,000 chars, and the model / context-reference / New Schedule controls were missing or dead.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const {
  SCHEDULE_REPEAT_OPTIONS,
  scheduleRepeatStateFromJob: fromJob,
  scheduleRepeatBody: bodyFor,
  scheduleRepeatKey,
} = await import(pathToFileURL(path.join(root, 'web-ui/src/components/schedule-repeat.js')).href);

// 1. No fake "manual only" mode: the scheduler has none (pausing is manual-only; Run Now ignores pause).
assert.ok(!SCHEDULE_REPEAT_OPTIONS.some(([value]) => value === 'manual'), 'no "Never (manual only)" option');

// 2. Saved job -> form state.
const stateCases = [
  [{ cron: '*/15 * * * *' }, { repeat: '*/15 * * * *' }],
  [{ cron: '15 9,13,19 * * *' }, { repeat: 'custom', pattern: '15 9,13,19 * * *' }],
  [{ cron: '0 17 * * 0' }, { repeat: 'weekly', day: '0', time: '17:00' }],
  [{ cron: '30 8 * * 1-5' }, { repeat: 'weekday', time: '08:30' }],
  [{ cron: '5 7 */2 * *' }, { repeat: 'every48', time: '07:05' }],
  [{ cron: '0  9 * * *' }, { repeat: 'daily', time: '09:00' }],
  [{ cron: '0 9 */2 * 1' }, { repeat: 'custom', pattern: '0 9 */2 * 1' }],
  [{ cron: '0 13,17,20,23 * * *' }, { repeat: 'custom' }],
  [{ cron: null, run_at: '2026-12-11T15:30:00.000Z' }, { repeat: 'once' }],
  [null, { repeat: 'daily', time: '09:00' }],
];
for (const [job, expected] of stateCases) {
  const state = fromJob(job);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(state[key], value, `${JSON.stringify(job)} -> ${key}`);
  }
}
assert.ok(fromJob({ run_at: '2026-12-11T15:30:00.000Z' }).runAtLocal.startsWith('2026-12-1'), 'one-shot fills the date input');

// 3. An edit that leaves Repeat alone sends no schedule and no timezone, even for odd crons
//    and for a one-time job whose time has already passed.
const now = Date.parse('2026-12-02T17:00:00Z');
for (const job of [
  { cron: '*/15 * * * *' }, { cron: '15 9,13,19 * * *' }, { cron: '0 17 * * 0' },
  { cron: '0 13,17,20,23 * * *' }, { cron: null, run_at: '2026-11-01T10:00:00.000Z' },
]) {
  const state = fromJob(job);
  assert.deepEqual(bodyFor({ ...state }, { original: state, now }), { ok: true, fields: {} }, `unchanged ${JSON.stringify(job)}`);
}
// Hidden inputs do not count as a change (time is irrelevant for "Every 15 minutes").
const every15 = fromJob({ cron: '*/15 * * * *' });
assert.equal(scheduleRepeatKey({ ...every15, time: '23:59' }), scheduleRepeatKey(every15));

// 4. One time saves run_at, never a cron (an ISO date used to land in the cron field).
const once = bodyFor({ repeat: 'once', runAtLocal: '2026-12-20T09:30' }, { now });
assert.equal(once.ok, true);
assert.equal(once.fields.schedule.kind, 'one-shot');
assert.equal(new Date(once.fields.schedule.run_at).getTime(), new Date('2026-12-20T09:30').getTime());
assert.ok(!('pattern' in once.fields));
assert.equal(bodyFor({ repeat: 'once', runAtLocal: '2026-11-20T09:30' }, { now }).ok, false, 'past one-time rejected');
assert.equal(bodyFor({ repeat: 'once', runAtLocal: '' }, { now }).ok, false, 'missing one-time rejected');

// 5. Custom: cron goes as pattern, plain English goes to the server parser, junk is caught.
assert.deepEqual(bodyFor({ repeat: 'custom', pattern: '0 9 * * 1-5' }).fields, { pattern: '0 9 * * 1-5' });
assert.deepEqual(bodyFor({ repeat: 'custom', pattern: 'weekdays at 9am' }).fields, { schedule: { text: 'weekdays at 9am' } });
assert.match(bodyFor({ repeat: 'custom', pattern: '0 9 * *' }).error, /5 fields/);
assert.equal(bodyFor({ repeat: 'custom', pattern: '2026-12-11T15:30:00.000Z' }).ok, false, 'ISO date is not a cron');
assert.equal(bodyFor({ repeat: 'custom', pattern: '' }).ok, false);

// 6. Timed choices build the right cron; a changed edit sends it.
assert.deepEqual(bodyFor({ repeat: 'weekly', day: '3', time: '14:05' }).fields, { pattern: '5 14 * * 3' });
assert.deepEqual(bodyFor({ repeat: 'weekday', time: '08:00' }).fields, { pattern: '0 8 * * 1-5' });
assert.deepEqual(bodyFor({ repeat: 'every48', time: '07:05' }).fields, { pattern: '5 7 */2 * *' });
assert.deepEqual(bodyFor({ repeat: '0 */6 * * *' }).fields, { pattern: '0 */6 * * *' });
const daily = fromJob({ cron: '0 9 * * *' });
assert.deepEqual(bodyFor({ ...daily, time: '10:00' }, { original: daily }).fields, { pattern: '0 10 * * *' });
assert.equal(bodyFor({ repeat: 'daily', time: '' }).ok, false);

// 7. Source guards for the HTTP route and both surfaces.
const router = read('src/gateway/routes/teams.router.ts');
assert.doesNotMatch(router, /String\(prompt\)\.slice\(0, 2000\)/, 'prompts are never silently truncated');
assert.match(router, /SCHEDULE_PROMPT_MAX_CHARS = 20000/);
assert.match(router, /model: String\(job\.model \|\| ''\)\.trim\(\)/, '/api/schedules returns the job model');
assert.match(router, /kind: job\.kind === 'script' \? 'script' : 'agent'/, '/api/schedules returns the job kind');
assert.match(router, /if \(hasModel\) partial\.model = scheduleModel \|\| undefined;/, 'PUT can set and clear the model');

const html = read('web-ui/index.html');
for (const id of ['schedule-model', 'schedule-day', 'schedule-run-at', 'schedule-tz-hint', 'schedule-context-ref-list', 'schedule-ctx-title', 'schedule-ctx-modal', 'schedule-ctx-modal-title']) {
  assert.ok(html.includes(`id="${id}"`), `desktop modal has #${id}`);
}
assert.ok(!html.includes('Never (manual only)'));

const desktop = read('web-ui/src/pages/SchedulePage.js');
assert.match(desktop, /scheduleRepeatBody\(_readScheduleRepeatState\(\), \{ original: _scheduleRepeatOriginal \}\)/);
assert.doesNotMatch(desktop, /pattern: pattern \|\| '0 9 \* \* \*'/, 'no silent daily-9AM fallback');
assert.match(desktop, /scheduleChanged \? \{ timezone:/, 'timezone only sent with a changed schedule');

const mobile = read('web-ui/src/mobile/mobile-schedule-pages.js');
assert.match(mobile, /querySelector\('\.pm-cta'\)\?\.addEventListener\('click'/, 'mobile New Schedule is wired');
assert.match(mobile, /scheduleRepeatBody\(readRepeat\(\), \{ original \}\)/);
assert.doesNotMatch(mobile, /data-field="subagent"/, 'mobile owner is a picker, not free text');
assert.match(mobile, /context_refs: contextRefs/, 'mobile edits context references');
assert.match(read('web-ui/src/mobile/mobile-router.js'), /=== 'new'\) \{\s*return owner\.renderScheduleEditorPage\(slot, \{ create: true/);
assert.match(read('web-ui/src/styles/mobile-schedule.css'), /\.pm-schedule-editor \*, [^{]*\{ box-sizing: border-box; \}/, 'mobile inputs stay inside the card');
assert.doesNotMatch(read('web-ui/src/styles/mobile.css'), /\.pm-schedule-editor\b/, 'editor styles are route-owned, not in the shared mobile.css');
assert.match(mobile, /ensureMobileStyleOwner\('schedule'\)/, 'the editor installs its route stylesheet');
assert.match(read('web-ui/src/mobile/mobile-style-owners.js'), /schedule: Object\.freeze\(\[[\s\S]*?mobile-schedule\.css/);
// The Runs on helpers stay out of agent-model-picker.js, which ships in the mobile chat bundle.
assert.doesNotMatch(read('web-ui/src/components/agent-model-picker.js'), /function modelRouteOptionsHtml|function loadModelRouteChoices/);

console.log('schedule editor regressions passed');
