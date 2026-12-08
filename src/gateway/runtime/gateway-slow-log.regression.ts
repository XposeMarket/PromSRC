// Gateway slow-request + event-loop-lag log (Dec 8 2026: a chat load timed out
// under 100% CPU and nothing recorded request durations or sub-5s blocks).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  buildSlowRequestRecord,
  createLagLogState,
  formatEventLoopLagLine,
  formatSlowRequestLine,
  nextLagDecision,
  trackSlowRequest,
} from './gateway-slow-log';

const NOW = Date.parse('2026-12-08T16:47:40.000Z');

// Slow request: logged with a sanitized route (no ids, no query string).
const slow = buildSlowRequestRecord({
  method: 'get', path: '/api/sessions/c5f8d4c8-6bc8-47aa-9b36-0cf8ae994cb4?token=SECRET', status: 200,
  durationMs: 10_412, finished: true, contentType: 'application/json; charset=utf-8', eventLoopUtilization: 0.9234, inflightTotal: 14,
}, 3_000, NOW, 42);
assert.ok(slow);
assert.equal(slow!.path, '/api/sessions/:id');
assert.equal(slow!.method, 'GET');
assert.equal(slow!.status, 200);
assert.equal(slow!.clientGaveUp, false);
assert.equal(slow!.eventLoopUtilization, 0.92);
assert.ok(!JSON.stringify(slow).includes('SECRET'));
assert.ok(!JSON.stringify(slow).includes('c5f8d4c8'));
assert.equal(formatSlowRequestLine(slow!), '[SlowRequest] GET /api/sessions/:id 200 in 10.4s; event loop busy 92%; 14 open requests');

// Fast requests, SSE streams and a disabled threshold log nothing.
assert.equal(buildSlowRequestRecord({ method: 'GET', path: '/api/health', status: 200, durationMs: 2_999, finished: true }, 3_000, NOW), null);
assert.equal(buildSlowRequestRecord({ method: 'POST', path: '/api/chat', status: 200, durationMs: 90_000, finished: true, contentType: 'text/event-stream' }, 3_000, NOW), null);
assert.equal(buildSlowRequestRecord({ method: 'GET', path: '/api/events', status: 200, durationMs: 90_000, finished: true, streaming: true }, 3_000, NOW), null);
assert.equal(buildSlowRequestRecord({ method: 'GET', path: '/api/sessions/x', status: 200, durationMs: 90_000, finished: true }, 0, NOW), null);

// Client gave up (socket closed before the response finished): flagged, no status.
const aborted = buildSlowRequestRecord({ method: 'GET', path: '/api/sessions/abc123', status: 200, durationMs: 10_000, finished: false }, 3_000, NOW);
assert.equal(aborted!.clientGaveUp, true);
assert.equal(aborted!.status, null);
assert.equal(formatSlowRequestLine(aborted!), '[SlowRequest] GET /api/sessions/:id client gave up after 10.0s');

// trackSlowRequest: a fast request emits nothing (listeners only, no log work).
{
  const res = new EventEmitter() as any;
  res.statusCode = 200; res.getHeader = () => 'application/json'; res.writableFinished = true;
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg: string) => { warnings.push(String(msg)); };
  try {
    trackSlowRequest({ method: 'GET', url: '/api/health' } as any, res);
    res.emit('finish'); res.emit('close');
    trackSlowRequest({ method: 'GET', url: '/api/events' } as any, new EventEmitter() as any, true);
  } finally { console.warn = origWarn; }
  assert.deepEqual(warnings, []);
}

// Lag: first block logs; blocks inside 5 s are counted into the next line.
const state = createLagLogState();
assert.equal(nextLagDecision(state, 400, 1_000, NOW).log, false);
const first = nextLagDecision(state, 2_400, 1_000, NOW);
assert.deepEqual(first, { log: true, lagMs: 2_400, suppressedCount: 0, suppressedWorstMs: 0 });
assert.equal(nextLagDecision(state, 1_500, 1_000, NOW + 1_000).log, false);
assert.equal(nextLagDecision(state, 3_100, 1_000, NOW + 2_000).log, false);
const second = nextLagDecision(state, 1_200, 1_000, NOW + 5_000);
assert.deepEqual(second, { log: true, lagMs: 1_200, suppressedCount: 2, suppressedWorstMs: 3_100 });

// A suppressed burst with no later block is flushed as a summary once the interval passes.
assert.equal(nextLagDecision(state, 1_800, 1_000, NOW + 6_000).log, false);
assert.equal(nextLagDecision(state, 10, 1_000, NOW + 7_000).log, false);
const summary = nextLagDecision(state, 10, 1_000, NOW + 10_000);
assert.deepEqual(summary, { log: true, lagMs: null, suppressedCount: 1, suppressedWorstMs: 1_800 });
assert.equal(nextLagDecision(state, 10, 1_000, NOW + 20_000).log, false);

// Threshold 0 disables lag logging.
assert.equal(nextLagDecision(createLagLogState(), 60_000, 0, NOW).log, false);

assert.equal(formatEventLoopLagLine({
  ts: '', kind: 'event_loop_lag', pid: 1, lagMs: 2_400, suppressedCount: 2, suppressedWorstMs: 3_100,
  openRequests: [{ method: 'GET', path: '/api/sessions/:id', ageMs: 9_800 }], openRequestTotal: 12, runningRuntimes: 5, rssMb: 1490,
}), '[EventLoopLag] gateway blocked 2.4s (+2 more, worst 3.1s); 12 open requests (oldest GET /api/sessions/:id 9.8s); 5 runtimes running; rss 1490 MB');

console.log('gateway slow-request + event-loop-lag log regression: PASS');
