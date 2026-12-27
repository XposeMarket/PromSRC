import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const source = read('web-ui/src/mobile/mobile-api.js');
const generated = read('generated/public-web-ui/static/mobile/mobile-api.js');

assert.equal(source, generated, 'generated mobile API shim must match canonical source');
assert.match(source, /function _mobileGatewayCacheScope\(\)/, 'mobile caches need an explicit gateway namespace');
assert.match(source, /__pmMobileActiveGatewayId/, 'gateway cache namespace should prefer the catalog gateway id');
assert.match(source, /function _mobilePageCacheId\(key, scope = _mobileGatewayCacheScope\(\)\)/, 'page cache keys must include the selected gateway scope');
assert.match(source, /function _coalesceMobilePageRequest\(key, factory, scope = _mobileGatewayCacheScope\(\)\)/, 'in-flight page requests must be gateway-scoped');
assert.match(source, /loadMobileSchedules[\s\S]*const cacheScope = _mobileGatewayCacheScope\(\)[\s\S]*getCachedMobilePageData\('schedules', 21_600_000, cacheScope\)[\s\S]*_coalesceMobilePageRequest\('schedules',[\s\S]*cacheScope\)/, 'schedule cache/read coalescing must stay on one gateway');
assert.match(source, /let _teamsCache = \{ scope: '', at: 0, list: null \};[\s\S]*_teamsCache\.scope === cacheScope/, 'short-lived teams memory cache must include gateway identity');
assert.match(source, /loadMobileSubagents[\s\S]*const cacheScope = _mobileGatewayCacheScope\(\)[\s\S]*getCachedMobilePageData\('subagents', 21_600_000, cacheScope\)[\s\S]*_saveMobilePageData\('subagents', normalized, cacheScope\)/, 'subagent cache must be gateway-scoped');
assert.match(source, /loadBgTasks[\s\S]*const cacheScope = _mobileGatewayCacheScope\(\)[\s\S]*getCachedMobilePageData\('tasks', 8_000, cacheScope\)[\s\S]*_saveMobilePageData\('tasks', r\.tasks, cacheScope\)/, 'background-task cache must be gateway-scoped');
assert.match(source, /function _sessionCacheKey\(sid, scope = _mobileGatewayCacheScope\(\)\)/, 'chat session cache keys must include gateway identity');
assert.match(source, /loadMobileChatSession[\s\S]*const gatewayScope = _mobileGatewayCacheScope\(\)[\s\S]*requestKey = `\$\{gatewayScope\}:/, 'session in-flight request keys must include gateway identity');
assert.match(source, /_sessionCacheSet\(sid, session, gatewayScope\)/, 'a session response must be saved under the gateway scope captured when its request started');
assert.match(source, /const _sessionCacheSessionGenerations = new Map\(\)/, 'session cache invalidation must track per-session generations');
assert.match(source, /Array\.from\(_sessionRequests\.keys\(\)\)\.forEach/, 'session invalidation must evict stale coalesced requests');
assert.match(source, /cacheGeneration === _sessionCacheGenerationFor\(sid, gatewayScope\)/, 'stale session responses must not refill an invalidated cache');
assert.match(source, /const _mobileHistoryClients = new Map\(\)[\s\S]*loadMobileChatHistoryPage[\s\S]*const gatewayScope = _mobileGatewayCacheScope\(\)[\s\S]*_mobileHistoryClients\.get\(gatewayScope\)\.loadOlder/, 'cursor page request coalescing must not cross gateway identities');

// The same local session id can exist on both machines. A scoped drawer link
// must switch not only the API but also the transcript, attachments and cache.
const state = read('web-ui/src/mobile/chat/state.js');
const ownerCode = state.slice(state.indexOf('const threadOwners ='), state.indexOf('export const mobileChatRuntimeAdapter'));
const chat = { threads: { duplicate: ['desktop'] }, attachments: { duplicate: ['desktop file'] }, drawerRunSessionIds: new Set(['duplicate']) };
const { select, key } = new Function('__pmChat', 'getMobileSessionTarget',
  `${ownerCode.replaceAll('export function', 'function')}\nreturn { select: selectMobileThreadOwner, key: mobileThreadCacheKey };`
)(chat, () => ({ gatewayId: 'desktop' }));
select('duplicate', 'desktop');
assert.equal(key('duplicate'), 'duplicate', 'existing cache stays with original binding');
select('duplicate', 'mac');
assert.equal(key('duplicate'), 'mac::duplicate');
assert.equal(chat.threads.duplicate, undefined);
assert.equal(chat.attachments.duplicate, undefined);
assert.equal(chat.drawerRunSessionIds.size, 0);
chat.threads.duplicate = ['mac'];
select('duplicate', 'desktop');
assert.deepEqual(chat.threads.duplicate, ['desktop']);
assert.deepEqual(chat.attachments.duplicate, ['desktop file']);
select('duplicate', 'mac');
assert.deepEqual(chat.threads.duplicate, ['mac']);
assert.equal(chat.attachments.duplicate, undefined);
console.log('[test-mobile-gateway-cache-isolation] passed: mobile page/session caches, thread state and in-flight requests are gateway-scoped');
