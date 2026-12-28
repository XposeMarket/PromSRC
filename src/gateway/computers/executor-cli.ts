/**
 * Program the other computer runs. Bundled to one file by
 * scripts/build-computer-executor.mjs.
 *
 *   join --home <address> --key <home key> --code <join code> [--name <name>] [--prepared]
 *   run | stop | status | leave
 *   background on | off
 *   projects-folder [<folder>]
 *
 * `join` and `run` start a small supervisor that runs the real program as a
 * child: it restarts it after a crash and after an update, and puts the previous
 * version back when a new one cannot connect.
 */
import { execFile, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { backgroundOn, startHidden, turnOff, turnOn } from './autostart';
import { Executor, forgetHome } from './executor';
import { readJson, replaceFile, writeJson } from './json-file';
import { sha256, type KeyPair } from './protocol';
import { startOf, stopTree } from './processes';

const dir = path.resolve(process.env.PROMETHEUS_COMPUTER_DIR || path.join(os.homedir(), '.prometheus-computer'));
const script = path.resolve(process.argv[1]);
const previous = path.join(dir, 'executor.prev.cjs');
const flag = (name: string): string => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? String(process.argv[at + 1] || '') : ''; };
/** Only the installed copy may be replaced. A program started from a source folder is left alone. */
const installed = script === path.join(dir, 'executor.cjs');

const UPDATED = 75;
const FINISHED = 0;
const GAVE_UP = 3;

/** How long a version Home sent has to connect before the one before it comes back. */
const PROBATION_MS = Number(process.env.PROMETHEUS_COMPUTER_PROBATION_MS) || 5 * 60_000;
/** `trying` is a version that has not connected yet. It is on disk, so a restart in between changes nothing. */
type Versions = { trying?: string; declined?: string[] };
const versionsFile = path.join(dir, 'versions.json');
const versions = async (): Promise<Versions> => (await readJson<Versions>(versionsFile).catch(() => null)) || {};

type Settings = { projectsDir?: string };
const settings = async (): Promise<Settings> => (await readJson<Settings>(path.join(dir, 'settings.json'))) || {};

const socketPath = (): string => {
  const id = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 16);
  return process.platform === 'win32' ? `\\\\.\\pipe\\prometheus-computer-${id}` : `/tmp/prometheus-computer-${process.getuid!()}-${id}.sock`;
};

/** Asks the program that is already running. Null when none is. */
function tellRunning(message: string): Promise<string | null> {
  return new Promise((resolve) => {
    let answer = '';
    const socket: net.Socket = net.connect(socketPath(), () => socket.write(`${message}\n`));
    socket.setTimeout(20_000, () => socket.destroy());
    socket.on('data', (chunk) => { answer += chunk; });
    socket.on('error', () => resolve(null));
    socket.on('close', () => resolve(answer.trim()));
  });
}

/** Held for the life of the process, and released by the system however it ends. */
async function lockOrExit(onMessage: (message: string) => string): Promise<void> {
  const address = socketPath();
  const listen = (): Promise<boolean> => new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => { /* the asker went away */ });
      socket.once('data', (chunk) => socket.end(onMessage(String(chunk).trim())));
    });
    server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? resolve(false) : reject(error)));
    server.listen(address, () => { if (process.platform !== 'win32') fs.chmodSync(address, 0o600); server.unref(); resolve(true); });
  });
  if (await listen()) return;
  if (await tellRunning('status') === null) {
    await fs.promises.rm(address, { force: true });
    if (await listen()) return;
  }
  console.error('Prometheus is already running for this computer.');
  process.exit(GAVE_UP);
}

async function watchdog(pid: number, startedAt: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  let done = false;
  const known = startOf(pid);
  process.stdin.on('data', (chunk) => { if (String(chunk).includes('done')) done = true; });
  await new Promise((resolve) => { process.stdin.once('end', resolve); process.stdin.once('error', resolve); process.stdin.once('close', resolve); });
  if (!done) await stopTree({ pid, startedAt: (await known) ?? startedAt });
}

/** Checked before it replaces anything: it must start and know its own version line. */
async function install(program: Buffer): Promise<void> {
  const next = path.join(dir, 'executor.new.cjs');
  await fs.promises.writeFile(next, program, { mode: 0o600 });
  const works = await new Promise<boolean>((resolve) => execFile(process.execPath, [next, '__check'], { windowsHide: true, timeout: 20_000 }, (error, stdout) => resolve(!error && String(stdout).trim() === `prometheus-computer ${sha256(program)}`)));
  if (!works) { await fs.promises.rm(next, { force: true }); throw new Error('it did not start on this computer'); }
  await fs.promises.copyFile(script, previous);
  await writeJson(versionsFile, { ...(await versions()), trying: sha256(program) });
  await replaceFile(next, script);
}

/** Puts the version before back, and remembers not to take the failed one again. */
async function goBack(): Promise<void> {
  const { trying, declined = [] } = await versions();
  if (!trying || !fs.existsSync(previous)) return;
  console.log('The version Home sent did not work here. Going back to the one before.');
  const copy = path.join(dir, 'executor.back.cjs');
  await fs.promises.copyFile(previous, copy);
  await replaceFile(copy, script);
  await writeJson(versionsFile, { declined: [trying, ...declined.filter((item) => item !== trying)].slice(0, 20) });
}

/** Keeps one child running. Returns the exit code to end with. */
async function supervise(first: string[]): Promise<number> {
  let args = first;
  let child: ReturnType<typeof spawn> | null = null;
  let stopping = false;
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, () => { stopping = true; if (name !== 'SIGINT') child?.kill(name); });
  const log = path.join(dir, 'program.log');
  const size = await fs.promises.stat(log).then((stat) => stat.size, () => 0);
  if (size > 5 * 1024 * 1024) await fs.promises.truncate(log).catch(() => { /* in use; it only grows a little more */ });
  for (let failures = 0; ;) {
    let connected = false;
    const unproven = Boolean((await versions()).trying);
    const startedAt = Date.now();
    let tooLong: NodeJS.Timeout | undefined;
    const code = await new Promise<number>((resolve) => {
      // Running but not able to connect is a failure too.
      if (unproven) tooLong = setTimeout(() => { if (!connected && !stopping) { failures = 3; child?.kill('SIGKILL'); } }, PROBATION_MS);
      child = spawn(process.execPath, [...process.execArgv, script, ...args], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true, env: process.env });
      child.on('message', (message) => {
        if (message !== 'connected') return;
        connected = true;
        clearTimeout(tooLong);
        void versions().then(({ trying, ...rest }) => (trying ? writeJson(versionsFile, rest) : undefined)).catch(() => { /* tried again next time */ });
      });
      child.once('error', () => resolve(1));
      child.once('exit', (exit) => resolve(exit ?? 1));
    });
    clearTimeout(tooLong);
    if (code === UPDATED) { args = ['__run']; failures = 0; continue; }
    // Giving up is final for a version that worked before. For one on probation it is one more failure.
    const failedTrial = unproven && !connected && !stopping && code !== FINISHED;
    if (!failedTrial && (code === FINISHED || code === GAVE_UP || stopping)) return code === GAVE_UP ? 1 : 0;
    if (connected) args = ['__run'];
    failures = connected || (!unproven && Date.now() - startedAt > 10 * 60_000) ? 1 : failures + 1;
    if (unproven && !connected && failures >= 3) { await goBack(); failures = 0; }
    // A join that failed is over: its code is used up.
    if (args[0] === '__join' && !connected) return 1;
    await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 2_000 * 2 ** Math.min(failures, 5))));
  }
}

async function work(join: boolean): Promise<void> {
  let state = 'starting';
  let executor: Executor | null = null;
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    console.log('\nStopping...');
    void Promise.resolve(executor?.close()).finally(() => process.exit(FINISHED));
  };
  await lockOrExit((message) => {
    if (message === 'stop') { setImmediate(stop); return 'stopping'; }
    // Stopped in the same step as the answer, so no work can begin in between.
    if (message === 'stop-if-idle') { if (executor?.busy) return 'busy'; stop(); return 'stopping'; }
    return JSON.stringify({ state: executor?.connected ? 'connected' : state, pid: process.pid });
  });
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  executor = new Executor({
    dir, projectsDir: (await settings()).projectsDir, program: sha256(await fs.promises.readFile(script)), declined: (await versions()).declined, install: installed ? install : undefined,
    watchdog: { command: process.execPath, args: [...process.execArgv, script, '__watchdog'] },
    onReady: () => { state = 'offline'; if (process.connected) process.send?.('connected'); },
    onEnd: (reason) => {
      if (reason === 'updated') { process.exit(UPDATED); }
      console.log(reason === 'revoked' ? 'This computer is no longer connected to that Home.' : 'Not joined.');
      if (reason === 'revoked') void turnOff().catch((error) => console.log(error.message));
      setTimeout(() => process.exit(reason === 'revoked' ? FINISHED : GAVE_UP), 1_000);
    },
  });
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, stop);
  // Without its supervisor nothing would restart it, so it ends in an orderly way.
  if (process.send) process.on('disconnect', stop);
  // Made before Home was told about this computer, so Home already knows which key to expect. Used once.
  const prepared = path.join(dir, 'prepared.json');
  const keys = join && process.argv.includes('--prepared') ? (await readJson<{ keys: KeyPair }>(prepared))?.keys : undefined;
  await executor.start(join ? { endpoint: flag('home'), homeKey: flag('key'), joinId: flag('code'), name: flag('name'), keys } : undefined);
  await fs.promises.rm(prepared, { force: true });
}

async function main(): Promise<void> {
  const command = process.argv[2] || 'run';
  if (command === '__watchdog') { await watchdog(Number(process.argv[3]), Number(process.argv[4])); process.exit(0); }
  if (command === '__check') { console.log(`prometheus-computer ${sha256(await fs.promises.readFile(script))}`); return; }
  if (command === '__run' || command === '__join') { await work(command === '__join'); return; }
  if (command === 'run') process.exit(await supervise(['__run']));
  if (command === 'join') process.exit(await supervise(['__join', ...process.argv.slice(3)]));

  const saved = await readJson<{ enrolled?: boolean; endpoint: string; name: string }>(path.join(dir, 'identity.json')).catch(() => null);
  if (command === 'status') {
    console.log(saved?.enrolled ? `This computer has joined ${saved.endpoint} as "${saved.name}".` : 'This computer has not joined a Prometheus Home.');
    const running = await tellRunning('status');
    console.log(running ? `The program is running and ${/"connected"/.test(running) ? 'connected' : 'trying to connect'}.` : 'The program is not running.');
    console.log(`Starts at sign-in: ${await backgroundOn() ? 'yes' : 'no'}.`);
    return;
  }
  if (command === 'stop') { console.log(await tellRunning('stop') === null ? 'The program was not running.' : 'Stopping. Anything it was running is stopped too.'); return; }
  if (command === 'background') {
    const wanted = process.argv[3];
    if (wanted === 'off') { await turnOff(); console.log('It no longer starts at sign-in.'); return; }
    if (wanted !== 'on') { console.error('Use: background on, or background off'); process.exit(2); }
    if (!saved?.enrolled) { console.error('Join a Home first.'); process.exit(1); }
    if (await backgroundOn() && await tellRunning('status') !== null) { console.log('It is running and already starts when you sign in.'); return; }
    // Work there is never cut off for this. A version that does not know the question counts as busy.
    const answer = await tellRunning('stop-if-idle');
    const busy = answer === 'busy' || answer?.startsWith('{') === true;
    if (!busy) for (let i = 0; i < 100 && await tellRunning('status') !== null; i += 1) await new Promise((resolve) => setTimeout(resolve, 200));
    try { await turnOn({ node: process.execPath, script, dir }, !busy); } catch (error) {
      // No half-made login entry stays. If it was stopped for this, it runs on until the next sign-in.
      await turnOff().catch(() => { /* nothing was made */ });
      if (!busy) startHidden(process.execPath, script, dir);
      throw error;
    }
    console.log(busy ? 'From the next sign-in it starts by itself without a window. It is working now, so it was not restarted: keep it running until then. To undo: background off.'
      : 'It now runs without a window and starts when you sign in. To undo: background off, then stop.');
    return;
  }
  if (command === 'projects-folder') {
    const wanted = process.argv[3];
    if (!wanted) { console.log((await settings()).projectsDir || path.join(dir, 'projects')); return; }
    const folder = path.resolve(wanted);
    await fs.promises.mkdir(folder, { recursive: true });
    await writeJson(path.join(dir, 'settings.json'), { ...(await settings()), projectsDir: folder });
    console.log(`New project copies go to ${folder} the next time the program starts. Existing ones are not moved.`);
    if (await tellRunning('stop') !== null && await backgroundOn()) { await new Promise((resolve) => setTimeout(resolve, 3_000)); startHidden(process.execPath, script, dir); }
    return;
  }
  if (command === 'leave') {
    const stays = await turnOff().then(() => '', (error) => String(error.message));
    await tellRunning('stop');
    for (let i = 0; i < 100 && await tellRunning('status') !== null; i += 1) await new Promise((resolve) => setTimeout(resolve, 200));
    const executor = new Executor({ dir, watchdog: { command: process.execPath, args: [...process.execArgv, script, '__watchdog'] } });
    await executor.start().catch(() => { /* not joined, or no saved key */ });
    for (let i = 0; i < 50 && !executor.connected; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    const told = await executor.leave();
    await forgetHome(dir);
    console.log(told ? 'Left Home and removed this computer\'s key.' : 'Removed this computer\'s key. Home was not reachable, so remove this computer there too.');
    if (stays) console.log(stays);
    process.exit(0);
  }
  console.error('Use one of: join, run, stop, status, background on, background off, projects-folder, leave');
  process.exit(2);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(GAVE_UP); });
