// Regression: desktop "Retry loading" on a chat that failed to load must never
// restart the gateway (2026-12-08: a status-less history timeout was labeled
// "gateway unavailable" and Retry called prometheusGateway.restart()).
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPageSource } from './lib/page-source.cjs';

const source = readPageSource(new URL('../web-ui/src/pages/ChatPage.js', import.meta.url));
const start = source.indexOf('async function probeDesktopGatewayHealth(');
const end = source.indexOf('async function openSession(');
assert.ok(start > 0 && end > start, 'retry/restart helpers must sit before openSession');
const slice = source.slice(start, end);

// A status-less load error alone must not be classified as gateway-down.
assert.ok(!/isDesktopGatewayLoadError\(error\)\s*\|\|\s*!error\?\.status/.test(source),
  'status-less errors must not mark the gateway unavailable');

function harness({ healthy, confirm = false }) {
  const calls = { restart: 0, open: [], states: [] };
  const window = {
    activeChatSessionId: 'A',
    confirm: () => confirm,
    prometheusGateway: { restart: async () => { calls.restart += 1; return { ok: true, restarting: true }; } },
  };
  const ctx = vm.createContext({
    window, AbortController, setTimeout, clearTimeout,
    fetch: async (url) => {
      assert.equal(url, '/api/health');
      if (healthy === 'throw') throw new Error('network');
      return { ok: healthy === true };
    },
    setDesktopSessionLoadState: (id, status, details = {}) => calls.states.push({ id, status, ...details }),
    syncActiveChat: () => {},
    openSession: async (id) => { calls.open.push(id); return { id }; },
  });
  vm.runInContext(slice, ctx);
  return { ctx, calls };
}

// 1. Healthy gateway: Retry just re-fetches the chat.
{
  const { ctx, calls } = harness({ healthy: true });
  await ctx.retryOpenSession('A');
  assert.equal(calls.restart, 0, 'healthy retry must not restart');
  assert.deepEqual(calls.open, ['A']);
}

// 2. Unhealthy gateway: Retry still never restarts; it offers an explicit button.
for (const healthy of [false, 'throw']) {
  const { ctx, calls } = harness({ healthy });
  const result = await ctx.retryOpenSession('A');
  assert.equal(calls.restart, 0, 'unhealthy retry must not auto-restart');
  assert.deepEqual(calls.open, []);
  assert.equal(result.gatewayUnavailable, true);
  const last = calls.states.at(-1);
  assert.equal(last.status, 'error');
  assert.equal(last.offerGatewayRestart, true);
}

// 3. The explicit restart action requires confirmation.
{
  const { ctx, calls } = harness({ healthy: false, confirm: false });
  assert.equal(await ctx.restartGatewayForSession('A'), null);
  assert.equal(calls.restart, 0, 'declined confirm must not restart');
}
{
  const { ctx, calls } = harness({ healthy: false, confirm: true });
  await ctx.restartGatewayForSession('A');
  assert.equal(calls.restart, 1, 'confirmed click restarts once');
}

// 4. The notice only shows "Restart gateway" when the state offers it.
assert.ok(source.includes('loadState.offerGatewayRestart && typeof window.prometheusGateway?.restart'));

console.log('test-chat-retry-no-restart: ok');
