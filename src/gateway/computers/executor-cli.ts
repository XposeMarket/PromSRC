/**
 * Program the other computer runs. Bundled to one file by
 * scripts/build-computer-executor.mjs.
 *
 *   join --home <address> --key <home key> --code <join code> [--name <name>]
 *   run | status | leave
 */
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { Executor, forgetHome } from './executor';
import { startOf, stopTree } from './processes';

const dir = path.resolve(process.env.PROMETHEUS_COMPUTER_DIR || path.join(os.homedir(), '.prometheus-computer'));
const flag = (name: string): string => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? String(process.argv[at + 1] || '') : ''; };

/** Held for the life of the process, and released by the system however it ends. */
async function lockOrExit(): Promise<void> {
  const id = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 16);
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\prometheus-computer-${id}` : `/tmp/prometheus-computer-${process.getuid!()}-${id}.sock`;
  const listen = (): Promise<boolean> => new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end());
    server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? resolve(false) : reject(error)));
    server.listen(address, () => { server.unref(); resolve(true); });
  });
  if (await listen()) return;
  const live = await new Promise<boolean>((resolve) => {
    const socket = net.connect(address, () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  if (!live) {
    await fs.promises.rm(address, { force: true });
    if (await listen()) return;
  }
  console.error('Prometheus is already running for this computer in another window.');
  process.exit(1);
}

async function watchdog(pid: number, startedAt: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  let done = false;
  const known = startOf(pid);
  process.stdin.on('data', (chunk) => { if (String(chunk).includes('done')) done = true; });
  await new Promise((resolve) => { process.stdin.once('end', resolve); process.stdin.once('error', resolve); process.stdin.once('close', resolve); });
  if (!done) await stopTree({ pid, startedAt: (await known) ?? startedAt });
}

async function main(): Promise<void> {
  const command = process.argv[2] || 'run';
  if (command === '__watchdog') { await watchdog(Number(process.argv[3]), Number(process.argv[4])); process.exit(0); }
  if (command === 'status') {
    const saved = await fs.promises.readFile(path.join(dir, 'identity.json'), 'utf8').then(JSON.parse, () => null);
    console.log(saved?.enrolled ? `This computer has joined ${saved.endpoint} as "${saved.name}".` : 'This computer has not joined a Prometheus Home.');
    return;
  }
  if (!['join', 'run', 'leave'].includes(command)) { console.error('Use one of: join, run, status, leave'); process.exit(2); }
  await lockOrExit();
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const executor = new Executor({
    dir,
    watchdog: { command: process.execPath, args: [...process.execArgv, process.argv[1], '__watchdog'] },
    onEnd: (reason) => { console.log(reason === 'revoked' ? 'This computer is no longer connected to that Home.' : 'Not joined.'); setTimeout(() => process.exit(reason === 'revoked' ? 0 : 1), 300); },
  });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    console.log('\nStopping...');
    void executor.close().finally(() => process.exit(0));
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, stop);
  if (command === 'leave') {
    await executor.start().catch(() => { /* not joined, or no saved key */ });
    for (let i = 0; i < 50 && !executor.connected; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    const told = await executor.leave();
    await forgetHome(dir);
    console.log(told ? 'Left Home and removed this computer\'s key.' : 'Removed this computer\'s key. Home was not reachable, so remove this computer there too.');
    process.exit(0);
  }
  await executor.start(command === 'join' ? { endpoint: flag('home'), homeKey: flag('key'), joinId: flag('code'), name: flag('name') } : undefined);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
