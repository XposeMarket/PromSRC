/**
 * This computer working for another Home. An owner's phone that is paired with
 * both asks this one for its key, gives that key to Home, and brings Home's
 * answer back, so neither side ever has to trust an address or a pasted code.
 */
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { backgroundOn, turnOff } from './autostart';
import { forgetHome } from './executor';
import { isOwnHomeKey } from './runtime';
import { readJson, writeJson } from './json-file';
import { ComputerError, generateKeys, normalizeEndpoint, type KeyPair } from './protocol';

const dir = (): string => path.resolve(process.env.PROMETHEUS_COMPUTER_DIR || path.join(os.homedir(), '.prometheus-computer'));
const program = (): string => path.join(dir(), 'executor.cjs');
const prepared = (): string => path.join(dir(), 'prepared.json');
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const lastLine = (text: string): string => (text.split('\n').pop() || '').trim().slice(0, 200);
type Identity = { endpoint: string; homeKey: string; keys?: KeyPair; name: string; enrolled: boolean };
/** `warning` is something the owner should know about an action that did work. */
export type SelfState = { joined: boolean; home: string; name: string; running: boolean; background: boolean; warning?: string };

const run = (args: string[]): Promise<{ ok: boolean; text: string }> => new Promise((resolve) => {
  execFile(process.execPath, [program(), ...args], { windowsHide: true, timeout: 40_000, env: { ...process.env, PROMETHEUS_COMPUTER_DIR: dir() } }, (error, stdout, stderr) => resolve({ ok: !error, text: `${stdout}${stderr}`.trim() }));
});
const identityFile = (): string => path.join(dir(), 'identity.json');
const identity = (): Promise<Identity | null> => readJson<Identity>(identityFile()).catch(() => null);
const connected = async (): Promise<boolean> => /is running and connected/.test((await run(['status'])).text);

/**
 * What to tell someone who starts a chat in the Prometheus of a computer that works for another
 * one, or '' where chats start as usual. One place for new chats: that Home, which can work here.
 * Chats from before (`since` is when one was made) go on, and leaving that Home brings new ones back.
 */
export async function newChatsStartAt(since = Infinity): Promise<string> {
  const saved = await identity();
  // A computer that joined itself is still its own Home.
  if (!saved?.enrolled || isOwnHomeKey(saved.homeKey)) return '';
  // That file was written when it joined.
  if (since <= (await fs.promises.stat(identityFile())).mtimeMs) return '';
  return `This computer now works for another Prometheus, so new chats start there: ${saved.endpoint.replace(/^https?:\/\//, '')}. Choose this computer in its list to work here. To use this one by itself again, open Settings > Computers and choose "Stop working for it".`;
}

export async function selfState(warning?: string): Promise<SelfState> {
  const saved = await identity();
  const extra = warning ? { warning } : {};
  if (!saved?.enrolled) return { joined: false, home: '', name: os.hostname(), running: false, background: false, ...extra };
  return { joined: true, home: saved.endpoint, name: saved.name, running: await connected(), background: await backgroundOn(), ...extra };
}

/** Ends a program that has not joined anything, such as one left from an attempt that failed. */
async function stopProgram(): Promise<void> {
  if (!fs.existsSync(program())) return;
  await run(['stop']);
  for (const until = Date.now() + 20_000; Date.now() < until && !/is not running/.test((await run(['status'])).text);) await pause(300);
}

/** Makes this computer's key pair. Only the public half ever leaves. */
export async function prepareSelf(): Promise<{ deviceKey: string; name: string }> {
  if (joining) throw new ComputerError('busy', 'This computer is already joining a Home. Wait a moment.');
  if ((await identity())?.enrolled) throw new ComputerError('already_joined', 'This computer already works for a Prometheus Home. Stop that first.');
  const keys: KeyPair = generateKeys();
  await writeJson(prepared(), { keys, at: Date.now() });
  return { deviceKey: keys.publicKey, name: os.hostname().replace(/\.local$/i, '') };
}

let joining = false;
/** Joins with the prepared key, then keeps running without a window and at every sign-in. A failed attempt leaves nothing running. */
export async function joinHome(input: { endpoint: string; homeKey: string; joinId: string; name?: string }, bundle: string): Promise<SelfState> {
  const endpoint = normalizeEndpoint(input.endpoint);
  for (const value of [input.homeKey, input.joinId]) if (!/^[A-Za-z0-9_-]{1,200}$/.test(String(value))) throw new ComputerError('failed', 'The details from Home are not valid.');
  if (joining) throw new ComputerError('busy', 'This computer is already joining a Home. Wait a moment.');
  joining = true;
  try {
    if ((await identity())?.enrolled) throw new ComputerError('already_joined', 'This computer already works for a Prometheus Home. Stop that first.');
    const keys = (await readJson<{ keys: KeyPair }>(prepared()))?.keys;
    if (!keys) throw new ComputerError('failed', 'Start again from the phone.');
    await stopProgram();
    await fs.promises.writeFile(program(), bundle, { mode: 0o600 });
    const log = fs.openSync(path.join(dir(), 'program.log'), 'a');
    const child = spawn(process.execPath, [program(), 'join', '--prepared', '--home', endpoint, '--key', input.homeKey, '--code', input.joinId, ...(input.name ? ['--name', input.name.slice(0, 60)] : [])], {
      cwd: dir(), detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, PROMETHEUS_COMPUTER_DIR: dir() },
    });
    fs.closeSync(log);
    child.unref();
    let ended = false;
    child.once('exit', () => { ended = true; });
    child.once('error', () => { ended = true; });
    /** Joined to this Home with this key, and not at some other time. */
    const done = async (): Promise<boolean> => { const now = await identity(); return now?.enrolled === true && now.homeKey === input.homeKey && now.endpoint === endpoint && now.keys?.publicKey === keys.publicKey; };
    for (const until = Date.now() + JOIN_MS; !ended && Date.now() < until && !await done();) await pause(300);
    if (!await done()) {
      const turnedDown = ended;
      child.kill();
      await stopProgram();
      // It may have joined in the very last moment.
      if (!await done()) {
        await forgetHome(dir());
        throw new ComputerError('failed', turnedDown ? 'Home did not let this computer in. Start again from the phone.' : 'This computer could not reach Home. Check that Home\'s address works from here, then try again.');
      }
    }
    return await startSelf();
  } finally { joining = false; }
}
const JOIN_MS = Number(process.env.PROMETHEUS_COMPUTER_JOIN_MS) || 40_000;

/** Runs it without a window and at every sign-in, and says so when only part of that worked. */
export async function startSelf(): Promise<SelfState> {
  if (!(await identity())?.enrolled) throw new ComputerError('not_joined', 'This computer does not work for a Prometheus Home yet.');
  const { ok, text } = await run(['background', 'on']);
  let works = false;
  for (const until = Date.now() + 20_000; Date.now() < until && !(works = await connected());) await pause(500);
  const why = ok ? '' : ` ${lastLine(text)}`;
  if (!works) return selfState(`It has joined, but its program is not connected.${why} Press "Start" to try again.`);
  return selfState(ok ? undefined : `It works now, but it will not start by itself when you sign in.${why}`);
}

/** Stops working for Home, forgets it, and no longer starts at sign-in. Project copies on this computer stay. */
export async function leaveHome(): Promise<SelfState> {
  let text = '';
  if (fs.existsSync(program())) text = (await run(['leave'])).text;
  else { text = await turnOff().then(() => '', (error) => String(error.message)); await forgetHome(dir()); }
  if (fs.existsSync(path.join(dir(), 'identity.json'))) throw new ComputerError('failed', `This computer still works for that Home. ${lastLine(text)}`.trim());
  const left = [/Home was not reachable/.test(text) ? 'That Home was not reachable, so remove this computer there too.' : '', text.split('\n').find((line) => /still set to start/.test(line)) || ''].filter(Boolean);
  return selfState(left.length ? `It no longer works for that Home. ${left.join(' ')}` : undefined);
}
