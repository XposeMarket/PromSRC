import assert from 'node:assert/strict';
import fs from 'node:fs';
const source = fs.readFileSync('src/gateway/routes/hub.router.ts', 'utf8');
assert.match(source, /function readAuditLinesCached\(\)/, 'rich Skills/Tools Hub views must retain their existing audit-event source');
const tokenRoute = source.slice(source.indexOf("router.get('/api/hub/tokens/activity'"), source.indexOf("router.get('/api/hub/skills/usage'"));
assert.doesNotMatch(tokenRoute, /readAuditLinesCached/, 'hot token activity must not read/split the full audit JSONL');
assert.match(tokenRoute, /readAuditEarliestTimestampCached\(\)/);
assert.match(source, /st\.size >= cached\.size && firstBytes === cached\.firstBytes/);
assert.match(source, /AUDIT_INITIAL_SCAN_LIMIT_BYTES = 1024 \* 1024/);
// Nov 28 2026: materializing the ~220k-row usage ledger and reading tool observations synchronously
// froze the gateway for up to 3 s per Hub visit and added 250-770 MB of heap. Usage rows are streamed.
assert.doesNotMatch(source, /readModelUsageEvents\(/, 'Hub routes must stream usage rows with scanModelUsageEvents, never materialize the ledger');
assert.doesNotMatch(source, /readAllToolObservations\(/, 'Hub routes must use readAllToolObservationsAsync (the sync reader blocks ~1.2 s)');
assert.match(tokenRoute, /scanModelUsageEvents\(/, 'token activity streams usage rows');
console.log('Hub audit cache contract regression: ok');
