import { availableParallelism } from 'node:os';

// libuv sizes its pool at process startup. Only adjust the replacement child,
// leaving custom pools and smaller machines alone.
export function quickRestartPool(hot: boolean, configured: string | undefined, cpus = availableParallelism()) {
  return hot && configured === undefined && cpus >= 12 ? { UV_THREADPOOL_SIZE: '8' } : {};
}

// Keep a libuv slot for filesystem/DNS work and CPU room for the gateway.
// The vault already shares in-flight work for identical entries.
export function vaultWarmupWorkers(cpus = availableParallelism(), pool = Number(process.env.UV_THREADPOOL_SIZE || 4)) {
  const slots = Number.isSafeInteger(pool) && pool > 0 ? pool : 1;
  if (cpus >= 12 && slots >= 8) return 6; // Leave at least two slots for other work.
  return Math.max(1, Math.min(slots - 1, cpus >= 8 ? 3 : cpus >= 4 ? 2 : 1));
}
