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
for (const id of ['schedule-provider', 'schedule-model', 'schedule-reasoning', 'schedule-day', 'schedule-run-at', 'schedule-tz-hint', 'schedule-context-ref-list', 'schedule-ctx-title', 'schedule-ctx-modal', 'schedule-ctx-modal-title']) {
  assert.ok(html.includes(`id="${id}"`), `desktop modal has #${id}`);
}
assert.ok(!html.includes('Never (manual only)'));

const desktop = read('web-ui/src/pages/SchedulePage.js');
assert.match(desktop, /scheduleRepeatBody\(_readScheduleRepeatState\(\), \{ original: _scheduleRepeatOriginal \}\)/);
assert.doesNotMatch(desktop, /pattern: pattern \|\| '0 9 \* \* \*'/, 'no silent daily-9AM fallback');
assert.match(desktop, /if \(Object\.keys\(repeat\.fields\)\.length\) body\.timezone =/, 'timezone only sent with a changed schedule');

const mobile = read('web-ui/src/mobile/mobile-schedule-pages.js');
assert.match(mobile, /querySelector\('\.pm-cta'\)\?\.addEventListener\('click'/, 'mobile New Schedule is wired');
assert.match(mobile, /scheduleRepeatBody\(readRepeat\(\), \{ original: originalRepeat \}\)/);
assert.match(mobile, /if \(Object\.keys\(repeat\.fields\)\.length\) body\.timezone = timezone;/);
assert.doesNotMatch(mobile, /data-field="subagent"/, 'mobile owner is a picker, not free text');
assert.match(mobile, /body\.context_refs = contextRefs;/, 'mobile edits context references');
assert.match(read('web-ui/src/mobile/mobile-router.js'), /=== 'new'\) \{\s*return owner\.renderScheduleEditorPage\(slot, \{ create: true/);
assert.match(read('web-ui/src/styles/mobile-schedule.css'), /\.pm-schedule-editor \*, [^{]*\{ box-sizing: border-box; \}/, 'mobile inputs stay inside the card');
assert.doesNotMatch(read('web-ui/src/styles/mobile.css'), /\.pm-schedule-editor\b/, 'editor styles are route-owned, not in the shared mobile.css');
assert.match(mobile, /ensureMobileStyleOwner\('schedule'\)/, 'the editor installs its route stylesheet');
assert.match(read('web-ui/src/mobile/mobile-style-owners.js'), /schedule: Object\.freeze\(\[[\s\S]*?mobile-schedule\.css/);
// The Runs on helpers stay out of agent-model-picker.js, which ships in the mobile chat bundle.
assert.doesNotMatch(read('web-ui/src/components/agent-model-picker.js'), /function bindModelRoutePicker|function loadModelRouteChoices/);

// 8. Astra review round 1 (PR #1063): edits send only changed fields, saves stay bound to the opened
//    job, owner/model pickers are set before the async load, ids never reach inline JavaScript,
//    and the route refuses instead of guessing.
assert.match(desktop, /const job = _scheduleEditSnapshot;/, 'desktop Save is bound to the job captured on open');
assert.match(desktop, /if \(!isScript && promptChanged\) body\.prompt = prompt;/, 'untouched prompts are not resent');
assert.match(desktop, /\(!job \|\| ownerValue !== job\.owner\)\) body\.subagent_id/, 'owner only sent when changed');
assert.match(desktop, /\(job \? model !== job\.model : model\)\) body\.model = model;/, 'model only sent when changed');
assert.match(desktop, /_scheduleSkillsKey\(\) !== job\.skillsKey\) body\.skillIds/);
assert.match(desktop, /_scheduleRefsKey\(\) !== job\.refsKey\) body\.context_refs/);
assert.match(desktop, /const keep = sel\.value \|\| SCHEDULE_OWNER_MAIN;/, 'late agent list keeps the current owner selection');
assert.match(desktop, /if \(Array\.isArray\(modelChoices\)\) _scheduleRoute\(\)\.setChoices\(modelChoices\); \/\/ keeps the current selection/);
assert.match(desktop, /owner\.value = ownerValue;/, 'owner picker set synchronously when the editor opens');
assert.doesNotMatch(desktop, /onclick="(?:openScheduleCtxRefModal|removeScheduleSkill)\(/, 'no ids interpolated into inline JavaScript');
assert.match(desktop, /data-schedule-ctx-ref="\$\{escHtml\(ref\.id\)\}"/);
assert.match(mobile, /if \(!teamId && \(!snapshot \|\| owner !== snapshot\.owner\)\) body\.subagent_id/);
assert.match(mobile, /if \(!isScript && promptChanged\) body\.prompt = prompt;/);
assert.match(router, /if \(!existing\) return res\.status\(404\)/, 'PUT on a deleted job is a 404, not a silent no-op');
assert.match(router, /const ownerSupplied = hasIncomingTeam \|\| hasIncomingSubagent;/, 'PUT keeps routing unless an owner is supplied');
assert.match(router, /subagent_id: !ownerSupplied \? undefined/);
assert.match(router, /if \(!scheduleSpec\) throw scheduleInputError\('A schedule \(pattern or schedule\) is required\.'\);/, 'POST has no silent daily-09:00 default');
assert.match(router, /checkScheduleRunAt\(normalizedSchedule\);[\s\S]*checkScheduleRunAt\(normalizedSchedule\);/, 'past one-time runs refused on POST and PUT');
assert.match(router, /existing\.type === 'one-shot' && existing\.status === 'completed'\) \{[\s\S]{0,260}updates\.enabled = true;/, 'rescheduling a finished one-time job rearms it');
assert.match(router, /Context references are limited to 12,000 characters each\./, 'oversized references refused, not cut');
assert.match(router, /\/\^\[A-Za-z0-9_\.:-\]\{1,100\}\$\/\.test\(rawId\)/, 'context reference ids sanitized server-side');
// Astra round 2: ids sanitized on writes only (reads stay stable), empty schedules refused,
// per-reference routes refuse oversized text, names compared trimmed on both sides.
// Astra round 3: stored ids are read back verbatim (trimming merged ' a' and 'a'), and only known
// schedule fields count, so a typo key ({ patern: ... }) is refused instead of defaulting to 09:00.
assert.match(router, /const id = rawId\.trim\(\) && \(safe \|\| !sanitizeIds\) \? rawId :/);
assert.match(router, /if \(!scheduleSpecHasFields\(spec\)\) throw scheduleInputError/);
// Astra round 4: the same known-fields rule lives in the shared parser, so the schedule tools refuse a
// typo too; malformed context_refs (non-list, entry without title/text) are 400 instead of erasing refs;
// a stored legacy id is kept on writes; a bad timezone is 400 before owner side effects; the subagent
// tool path keeps ids verbatim.
assert.match(read('src/gateway/scheduling/schedule-pattern.ts'), /if \(!scheduleSpecHasFields\(schedule\)\) \{/);
assert.match(router, /if \(!Array\.isArray\(value\)\) throw scheduleInputError\('context_refs must be a list/);
assert.match(router, /Each context reference needs a title and some text\./);
assert.match(router, /const safe = \/\^\[A-Za-z0-9_\.:-\]\{1,100\}\$\/\.test\(rawId\) \|\| existingById\.has\(rawId\);/);
assert.equal((router.match(/checkScheduleTimezone\(timezone\);/g) || []).length, 2, 'POST and PUT check the timezone first');
assert.match(read('src/gateway/agents-runtime/subagent-executor.ts'), /const id = rawId\.trim\(\) \? rawId : `ref_/);
assert.equal((router.match(/\{ sanitizeIds: true \}/g) || []).length, 2, 'POST and PUT /api/schedules sanitize ref ids');
assert.match(router, /function readScheduleSpecInput\(body: any\)/);
assert.match(router, /throw scheduleInputError\('The schedule is empty/);
assert.equal((router.match(/limited to a 160-character title and 12,000 characters of text/g) || []).length, 2, 'per-reference POST and PUT refuse oversized refs');
assert.doesNotMatch(router, /String\(req\.body\.content\)\.trim\(\)\.slice\(0, 12000\)/);
assert.match(desktop, /if \(!job \|\| name !== job\.name\.trim\(\)\) body\.name = name;/);
assert.match(mobile, /name: String\(raw\.name \?\? item\.name \?\? ''\)\.trim\(\),/);
// Steward review: context_refs is picked by property presence once and that exact value is validated,
// so { context_refs: null | false | "" } is 400 instead of slipping past an `||` alias and erasing refs.
assert.match(router, /function readScheduleContextRefsInput\(body: any\): \{ supplied: boolean; value: any\[\] \}/);
assert.match(router, /const key = has\('context_refs'\) \? 'context_refs' : has\('contextReferences'\) \? 'contextReferences' : '';/);
assert.doesNotMatch(router, /if \(value === undefined \|\| value === null\) return;/, 'a supplied null is not skipped');
assert.doesNotMatch(router, /req\.body\??\.context_refs \|\| req\.body\??\.contextReferences/, 'no || alias lookup for incoming refs');
assert.equal((router.match(/const contextRefsInput = readScheduleContextRefsInput\(req\.body\);/g) || []).length, 2, 'POST and PUT share the helper');
assert.match(router, /normalizeScheduleContextRefs\(contextRefsInput\.value, \[\], \{ sanitizeIds: true \}\)/);
assert.match(router, /context_refs: contextRefsInput\.supplied\s*\? normalizeScheduleContextRefs\(contextRefsInput\.value,/);
assert.ok(router.indexOf('const contextRefsInput = readScheduleContextRefsInput(req.body);', router.indexOf("router.put('/api/schedules/:id'")) < router.indexOf('ensureScheduleRuntimeForAgent(incomingSubagentId'), 'PUT validates refs before side effects');

// 9. Runs on = Provider -> Model -> Reasoning on both surfaces (behaviour of the stored level and the
//    run-time options is in src/gateway/scheduling/schedule-reasoning.regression.ts).
assert.match(router, /reasoning_effort: String\(job\.reasoningEffort \|\| ''\)\.trim\(\)/, '/api/schedules returns the reasoning level');
assert.match(router, /const scheduleReasoning = checkScheduleReasoning\(req\.body\?\.reasoning_effort, scheduleModel\);/, 'POST checks the level against the model');
assert.match(router, /checkScheduleReasoning\(req\.body\.reasoning_effort, hasModel \? scheduleModel : existing\.model\)/, 'PUT checks it against the resulting model, before side effects');
assert.match(router, /if \(hasReasoning\) partial\.reasoningEffort = scheduleReasoning \|\| undefined;/, 'PUT can set and clear the level');
const routePicker = read('web-ui/src/components/model-route-choices.js');
assert.match(routePicker, /export function bindModelRoutePicker\(/);
assert.match(routePicker, /effortOptions\(providerId, modelId, false\)\.filter\(\(value\) => value !== 'none'\)/, 'levels come from the selected model, without none');
assert.match(routePicker, /route: \(\) => legacy \|\|/, 'a stored bare model name is returned unchanged (untouched Save never clears it)');
assert.match(desktop, /\(job \? reasoning !== job\.reasoning : reasoning\)\) body\.reasoning_effort = reasoning;/, 'desktop sends the level only when changed');
assert.match(mobile, /\(snapshot \? reasoning !== snapshot\.reasoning : reasoning\)\) body\.reasoning_effort = reasoning;/, 'mobile sends the level only when changed');
assert.match(mobile, /data-field="provider"[\s\S]*data-field="model"[\s\S]*data-field="reasoning"/, 'mobile has the three selectors');
const scheduler = read('src/gateway/scheduling/cron-scheduler.ts');
assert.equal((scheduler.match(/previewToolFilter,\s+undefined,\s+reasoningOptions,/g) || []).length, 3, 'all three scheduled handleChat calls pass the reasoning');
assert.match(read('src/gateway/server-v2.ts'), /toolFilter, attachments, reasoningOptions as Parameters<typeof handleChat>\[10\]\)/, 'the server forwards it to handleChat');

console.log('schedule editor regressions passed');
