/**
 * This computer working for another Home. An owner's phone that is paired with
 * both asks this one for its key, gives that key to Home, and brings Home's
 * answer back, so neither side ever has to trust an address or a pasted code.
 */
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { backgroundOn } from './autostart';
import { readJson, writeJson } from './json-file';
import { ComputerError, generateKeys, normalizeEndpoint, type KeyPair } from './protocol';

const dir = (): string => path.resolve(process.env.PROMETHEUS_COMPUTER_DIR || path.join(os.homedir(), '.prometheus-computer'));
const program = (): string => path.join(dir(), 'executor.cjs');
type Identity = { endpoint: string; name: string; enrolled: boolean };
export type SelfState = { joined: boolean; home: string; name: string; running: boolean; background: boolean };

const run = (args: string[]): Promise<string> => new Promise((resolve) => {
  execFile(process.execPath, [program(), ...args], { windowsHide: true, timeout: 40_000, env: { ...process.env, PROMETHEUS_COMPUTER_DIR: dir() } }, (_error, stdout, stderr) => resolve(`${stdout}${stderr}`));
});
const identity = (): Promise<Identity | null> => readJson<Identity>(path.join(dir(), 'identity.json')).catch(() => null);

export async function selfState(): Promise<SelfState> {
  const saved = await identity();
  if (!saved?.enrolled) return { joined: false, home: '', name: os.hostname(), running: false, background: false };
  return { joined: true, home: saved.endpoint, name: saved.name, running: /is running and connected/.test(await run(['status'])), background: await backgroundOn() };
}

/** Makes this computer's key pair. Only the public half ever leaves. */
export async function prepareSelf(): Promise<{ deviceKey: string; name: string }> {
  if ((await identity())?.enrolled) throw new ComputerError('already_joined', 'This computer already works for a Prometheus Home. Stop that first.');
  const keys: KeyPair = generateKeys();
  await writeJson(path.join(dir(), 'prepared.json'), { keys, at: Date.now() });
  return { deviceKey: keys.publicKey, name: os.hostname().replace(/\.local$/i, '') };
}

/** Joins with the prepared key, then keeps running without a window and at every sign-in. */
export async function joinHome(input: { endpoint: string; homeKey: string; joinId: string; name?: string }, bundle: string): Promise<SelfState> {
  const endpoint = normalizeEndpoint(input.endpoint);
  for (const value of [input.homeKey, input.joinId]) if (!/^[A-Za-z0-9_-]{1,200}$/.test(String(value))) throw new ComputerError('failed', 'The details from Home are not valid.');
  if ((await identity())?.enrolled) throw new ComputerError('already_joined', 'This computer already works for a Prometheus Home. Stop that first.');
  if (!fs.existsSync(path.join(dir(), 'prepared.json'))) throw new ComputerError('failed', 'Start again from the phone.');
  await fs.promises.writeFile(program(), bundle, { mode: 0o600 });
  const log = fs.openSync(path.join(dir(), 'program.log'), 'a');
  spawn(process.execPath, [program(), 'join', '--prepared', '--home', endpoint, '--key', input.homeKey, '--code', input.joinId, ...(input.name ? ['--name', input.name.slice(0, 60)] : [])], {
    cwd: dir(), detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, PROMETHEUS_COMPUTER_DIR: dir() },
  }).unref();
  fs.closeSync(log);
  for (const until = Date.now() + 40_000; !(await identity())?.enrolled;) {
    if (Date.now() > until) throw new ComputerError('failed', 'This computer could not reach Home. Check that Home\'s address works from here, then try again.');
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  // Tests run the real program but must not change what starts on this computer.
  if (process.env.PROMETHEUS_COMPUTER_NO_AUTOSTART === '1') return selfState();
  const text = await run(['background', 'on']);
  if (!/starts when you sign in/.test(text)) console.warn('[computers] could not turn on starting at sign-in:', text.trim().slice(0, 300));
  return selfState();
}

/** Stops working for Home, forgets it, and no longer starts at sign-in. Project copies on this computer stay. */
export async function leaveHome(): Promise<SelfState> {
  if (fs.existsSync(program())) await run(['leave']);
  return selfState();
}
