import type { SpawnOptions } from 'node:child_process';

// fork forwards options to spawn, although @types/node omits windowsHide on ForkOptions.
// A detached gateway has no console to inherit; its IPC workers must not open one.
export const backgroundWorkerOptions = { windowsHide: true } satisfies Pick<SpawnOptions, 'windowsHide'>;
