'use strict';
// Activity leases for hidden in-app browser tabs.
//
// A hidden tab only renders (and accepts trusted input) while its off-screen
// automation host is shown and unthrottled, so every action takes a lease. The
// old leases were a global cap of 2, each held for a fixed 12 s after any
// action, and a third tab failed instantly with "Maximum concurrent browser
// activity leases reached" - so a third chat or agent using the browser broke.
//
// Now:
//  - A lease is held while an action runs (scoped to the RPC request through
//    AsyncLocalStorage) and then kept warm for `graceMs` so back-to-back
//    actions stay fast.
//  - Warm (idle) leases are evicted first when another tab needs a slot.
//  - When every slot is busy with a running action, the request waits in a
//    FIFO queue for up to `waitMs` instead of failing instantly.
const { AsyncLocalStorage } = require('node:async_hooks');

function createNativeBrowserLeaseManager({
  max = 4,
  graceMs = 12_000,
  waitMs = 15_000,
  keyOf,
  activate,
  deactivate,
  now = () => Date.now(),
} = {}) {
  if (typeof keyOf !== 'function') throw new Error('keyOf is required');
  const leases = new Map(); // key -> { view, active, graceTimer, since }
  const waiters = []; // { key, view, resolve, reject, timer }
  const scope = new AsyncLocalStorage();
  const limit = Math.max(1, Number(max) || 1);

  function release(key) {
    const lease = leases.get(key);
    if (!lease) return;
    clearTimeout(lease.graceTimer);
    leases.delete(key);
    try { deactivate?.(lease.view); } catch {}
    pump();
  }

  function idleLeaseKey() {
    let oldest = null;
    for (const [key, lease] of leases) {
      if (lease.active > 0) continue;
      if (!oldest || lease.since < oldest.since) oldest = { key, since: lease.since };
    }
    return oldest?.key || null;
  }

  // `store` is the request scope of the caller that asked for the lease. A
  // queued waiter is granted from inside ANOTHER request's release, so the
  // scope must be captured at acquire time, never read here.
  function grant(key, view, store) {
    let lease = leases.get(key);
    if (!lease) {
      lease = { view, active: 0, graceTimer: null, since: now() };
      leases.set(key, lease);
    }
    clearTimeout(lease.graceTimer);
    lease.graceTimer = null;
    lease.active += 1;
    lease.since = now();
    if (store) store.held.push(key);
    try { activate?.(lease.view); } catch {}
    // Outside a request scope nothing will call done(): go straight to grace.
    if (!store) done(key);
    return { key, waitedMs: 0 };
  }

  function canGrant(key) {
    if (leases.has(key) || leases.size < limit) return true;
    const idle = idleLeaseKey();
    if (!idle) return false;
    release(idle);
    return leases.size < limit;
  }

  function pump() {
    while (waiters.length && canGrant(waiters[0].key)) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      const granted = grant(w.key, w.view, w.store);
      w.resolve({ ...granted, waitedMs: now() - w.startedAt });
    }
  }

  function acquire(view) {
    const key = keyOf(view);
    const store = scope.getStore();
    if (!waiters.length && canGrant(key)) return Promise.resolve(grant(key, view, store));
    return new Promise((resolve, reject) => {
      const waiter = { key, view, store, resolve, reject, startedAt: now(), timer: null };
      waiter.timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`The in-app browser is busy: ${leases.size} other tab${leases.size === 1 ? ' is' : 's are'} running actions right now and none finished within ${Math.round(waitMs / 1000)} s. Try again in a moment.`));
      }, waitMs);
      waiter.timer.unref?.();
      waiters.push(waiter);
      pump();
    });
  }

  function done(key) {
    const lease = leases.get(key);
    if (!lease) return;
    lease.active = Math.max(0, lease.active - 1);
    if (lease.active > 0) return;
    lease.since = now();
    clearTimeout(lease.graceTimer);
    lease.graceTimer = setTimeout(() => release(key), graceMs);
    lease.graceTimer.unref?.();
    pump();
  }

  /** Run one RPC request; leases it takes are marked done when it settles. */
  function runScoped(fn) {
    const store = { held: [] };
    return scope.run(store, async () => {
      try {
        return await fn();
      } finally {
        for (const key of store.held.splice(0)) done(key);
      }
    });
  }

  function forget(view) {
    const key = keyOf(view);
    release(key);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].key !== key) continue;
      const [w] = waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.reject(new Error('The browser tab closed while waiting to run an action.'));
    }
  }

  function has(key) { return leases.has(key); }

  function snapshot() {
    return {
      max: limit,
      held: [...leases.entries()].map(([key, l]) => ({ key, active: l.active })),
      waiting: waiters.length,
    };
  }

  return { acquire, done, runScoped, forget, has, snapshot, release };
}

module.exports = { createNativeBrowserLeaseManager };
