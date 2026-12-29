import { availableParallelism } from 'node:os';

// Keep a libuv slot for filesystem/DNS work and CPU room for the gateway.
// The vault already shares in-flight work for identical entries.
export function vaultWarmupWorkers(cpus = availableParallelism(), pool = Number(process.env.UV_THREADPOOL_SIZE || 4)) {
  const slots = Number.isSafeInteger(pool) && pool > 0 ? pool : 1;
  return Math.max(1, Math.min(slots - 1, cpus >= 8 ? 3 : cpus >= 4 ? 2 : 1));
}
