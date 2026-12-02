// Server half of the schedule-editor regressions (client half: scripts/test-schedule-editor.mjs).
// The desktop and mobile editors send custom text as `schedule.text` and one-time runs as `schedule.run_at`;
// these are the parser rules they rely on.
import assert from 'node:assert/strict';
import { normalizeScheduleSpec, parseSchedulePattern } from './schedule-pattern';

// Plain English is not mistaken for cron because it happens to have five words.
assert.equal(parseSchedulePattern('every day at 9 am', 'America/New_York').kind, 'recurring');
assert.equal((parseSchedulePattern('every day at 9 am', 'America/New_York') as any).cron, '0 9 * * *');
assert.equal((parseSchedulePattern('weekdays at 9am', 'America/New_York') as any).cron, '0 9 * * 1-5');
assert.equal((parseSchedulePattern('every monday at 5pm', 'America/New_York') as any).cron, '0 17 * * 1');
// Real cron still goes through as cron (5 and 6 fields).
assert.equal((parseSchedulePattern('0 9 * * 1-5', 'UTC') as any).cron, '0 9 * * 1-5');
assert.equal((parseSchedulePattern('*/15 * * * *', 'UTC') as any).cron, '*/15 * * * *');
assert.equal((parseSchedulePattern('0 0 9 * * 1-5', 'UTC') as any).cron, '0 0 9 * * 1-5');

// An ISO date is never stored as a recurring "cron" (croner would accept it as a one-time pattern).
assert.throws(() => normalizeScheduleSpec({ pattern: '2026-12-11T15:30:00.000Z' }, 'UTC'), /run_at/);
assert.throws(() => normalizeScheduleSpec({ cron: '2026-12-11 15:30' }, 'UTC'), /run_at/);
assert.throws(() => normalizeScheduleSpec({ pattern: '2030-01-02t12:00:00z' }, 'UTC'), /run_at/, 'lowercase ISO');
assert.throws(() => normalizeScheduleSpec({ pattern: '2030-01-02' }, 'UTC'), /run_at/, 'date only');
// ...while the one-shot path and text path work.
assert.equal(normalizeScheduleSpec({ kind: 'one-shot', run_at: '2026-12-11T15:30:00.000Z' }, 'UTC').kind, 'one-shot');
assert.equal((normalizeScheduleSpec({ text: 'every day at 9 am' }, 'UTC') as any).cron, '0 9 * * *');

console.log('schedule pattern editor regressions passed');
