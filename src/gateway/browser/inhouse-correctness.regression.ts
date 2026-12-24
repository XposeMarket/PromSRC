/**
 * Gateway side of the in-app browser correctness fixes:
 * dialog args, honest fill wording, distinct RPC errors and route timeouts,
 * dialog notes on tool results, and a real /api/system-stats CPU value.
 * Run: npx tsx src/gateway/browser/inhouse-correctness.regression.ts
 */
import assert from 'node:assert/strict';
import { requestedInHouseDialogAnswer, withInHouseDialogNotes } from './inhouse-dialogs';
import { describeInHouseTransportError, inHouseRouteTimeoutMs, rememberInHouseDialogNotes, takeInHouseDialogNotes } from './inhouse';
import { describeInHouseFill } from './inhouse-actions';
import { createSystemCpuMeter } from '../core/system-cpu';
import { getBrowserToolDefinitions } from './definitions';

// dialog / dialog_text arguments
assert.equal(requestedInHouseDialogAnswer({}), null);
assert.deepEqual(requestedInHouseDialogAnswer({ dialog: 'accept' }), { accept: true });
assert.deepEqual(requestedInHouseDialogAnswer({ dialog: 'Dismiss' }), { accept: false });
assert.deepEqual(requestedInHouseDialogAnswer({ dialog_text: 'Raul' }), { accept: true, text: 'Raul' });
assert.deepEqual(requestedInHouseDialogAnswer({ dialog: 'dismiss', dialog_text: 'ignored' }), { accept: false });
assert.match((requestedInHouseDialogAnswer({ dialog: 'maybe' }) as any).error, /dialog must be "accept" or "dismiss"/);

const schema = getBrowserToolDefinitions().find((d: any) => d?.function?.name === 'browser_act' || d?.name === 'browser_act');
const props = (schema?.function?.parameters || schema?.parameters || schema?.input_schema)?.properties || {};
assert.deepEqual(props.dialog?.enum, ['accept', 'dismiss'], 'browser_act exposes dialog');
assert.equal(props.dialog_text?.type, 'string', 'browser_act exposes dialog_text');

// Dialog notes reach the next text result once, per session.
rememberInHouseDialogNotes('s-1', ['Page dialog (alert) "hi": closed it with OK.']);
const withNotes = withInHouseDialogNotes({ name: 'browser_click', result: 'Clicked @3.' }, 's-1');
assert.equal(withNotes.result, 'Clicked @3.\nPage dialog (alert) "hi": closed it with OK.');
assert.deepEqual(takeInHouseDialogNotes('s-1'), [], 'notes are consumed');
assert.equal(withInHouseDialogNotes({ result: 'x' }, 's-2').result, 'x');

// Fill results say what the field really holds.
assert.equal(describeInHouseFill('@4', { role: 'combobox', name: 'Plan', method: 'native', value: 'Three', verified: true }, 'three'),
  'Filled @4 (combobox: "Plan") with "three". The field now shows "Three".');
assert.equal(describeInHouseFill('@5', { role: 'textbox', name: 'Email', method: 'typed', value: 'a@b.c', verified: true }, 'a@b.c'),
  'Filled @5 (textbox: "Email") with "a@b.c".');
assert.match(describeInHouseFill('@6', { role: 'slider', method: 'native', value: '75', warning: 'The slider snapped to 75 (min 0, max 100, step 5).' }, '77'), /NOTE: The slider snapped to 75/);
assert.match(describeInHouseFill('@7', { method: 'typed', verified: false }, 'x'), /Could not confirm the field value/);

// Transport failures are not page failures, and each says what happened.
const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
assert.match(describeInHouseTransportError('click', abort, 25_000), /desktop app did not answer the in-app browser "click" request within 25 s/);
assert.match(describeInHouseTransportError('open', { cause: { code: 'ECONNREFUSED' } }, 1000), /desktop app is closed or restarting/);
assert.doesNotMatch(describeInHouseTransportError('click', abort, 25_000), /Timed out connecting/);
assert.ok(inHouseRouteTimeoutMs('open') > 15_000, 'open outlasts the 15 s load budget');
assert.ok(inHouseRouteTimeoutMs('/click') > 10_000, 'actions outlast the 10 s page timeout');

// system-stats CPU: real value from the first read, and stable under bursts.
let t = 0;
let ticks = { idle: 1000, user: 1000 };
let cpuReads = 0;
let readCostMs = 0;
const meter = createSystemCpuMeter(() => { cpuReads++; t += readCostMs; return [{ times: { ...ticks } }]; }, () => t);
t = 1000; ticks = { idle: 1500, user: 1500 }; // 50% busy since boot
assert.equal(meter(), 50);
t = 1100; ticks = { idle: 1500, user: 1600 }; // a 100 ms burst reuses the last value
assert.equal(meter(), 50);
assert.equal(cpuReads, 2, 'a burst does not touch the OS');
// Measured from the last real sample (t=1000), not the ignored burst read.
t = 2000; ticks = { idle: 1550, user: 1650 }; // 50 idle of 200 ticks = 75% busy
assert.equal(meter(), 75);
// Starved PC: one reading takes 200 ms, so the next waits 20 s instead of blocking every poll.
t = 3000; readCostMs = 200; meter();
assert.equal(cpuReads, 4);
t += 19_000; meter();
assert.equal(cpuReads, 4, 'a slow reading holds off the next one');
t += 1_000; meter();
assert.equal(cpuReads, 5);

console.log('PASS in-app browser gateway: dialog args + notes, honest fill text, distinct RPC errors, route timeouts, system CPU');
