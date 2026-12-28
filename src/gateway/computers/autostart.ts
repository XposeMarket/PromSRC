/**
 * Running without a window: at sign-in, as the signed-in person, with no
 * administrator rights. Each system's own login entry is the only record, so what
 * this reports is what the system will do.
 */
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ComputerError } from './protocol';

const NAME = 'PrometheusComputer';
const LABEL = 'com.prometheus.computer';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

const run = (command: string, args: string[]): Promise<{ ok: boolean; text: string }> => new Promise((resolve) => {
  execFile(command, args, { windowsHide: true, timeout: 20_000 }, (error, stdout, stderr) => resolve({ ok: !error, text: `${stdout}${stderr}` }));
});
const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plist = (): string => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const unit = (): string => path.join(os.homedir(), '.config', 'systemd', 'user', 'prometheus-computer.service');

/** Tests must never change what starts when a real person signs in. '1': this system refuses it. 'stuck': it is on and cannot be removed. */
const testing = (): string => process.env.PROMETHEUS_COMPUTER_NO_AUTOSTART || '';

export type Program = { node: string; script: string; dir: string };

export async function backgroundOn(): Promise<boolean> {
  if (testing()) return testing() === 'stuck';
  if (process.platform === 'win32') return (await run('reg.exe', ['query', RUN_KEY, '/v', NAME])).ok;
  return fs.existsSync(process.platform === 'darwin' ? plist() : unit());
}

/** Starts it at every sign-in, and also now unless `startNow` is false because it is running already. */
export async function turnOn({ node, script, dir }: Program, startNow = true): Promise<void> {
  if (testing()) throw new ComputerError('failed', 'Starting at sign-in is not allowed here.');
  if (process.platform === 'win32') {
    // conhost runs a console program without showing a window.
    const line = `conhost.exe --headless "${node}" "${script}" run`;
    if (/"[^"]*%[^"]*"/.test(line)) throw new ComputerError('failed', 'This folder name cannot be used for starting at sign-in.');
    if (!(await run('reg.exe', ['add', RUN_KEY, '/v', NAME, '/t', 'REG_SZ', '/d', line, '/f'])).ok) throw new ComputerError('failed', 'Windows did not accept starting this at sign-in. A device policy may control startup programs.');
    if (startNow) startHidden(node, script, dir);
    return;
  }
  const log = path.join(dir, 'program.log');
  if (process.platform === 'darwin') {
    await fs.promises.mkdir(path.dirname(plist()), { recursive: true });
    await fs.promises.writeFile(plist(), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string><string>run</string></array>
<key>EnvironmentVariables</key><dict><key>PROMETHEUS_COMPUTER_DIR</key><string>${xml(dir)}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
    // The system reads this folder at the next sign-in by itself.
    if (!startNow) return;
    const domain = `gui/${process.getuid!()}`;
    await run('/bin/launchctl', ['bootout', `${domain}/${LABEL}`]);
    const started = await run('/bin/launchctl', ['bootstrap', domain, plist()]);
    if (!started.ok) throw new ComputerError('failed', `macOS did not start it: ${started.text.trim().slice(0, 200)}`);
    return;
  }
  if (!(await run('systemctl', ['--user', '--version'])).ok) throw new ComputerError('unsupported', 'Starting at sign-in needs systemd on Linux. You can still run it in a window.');
  await fs.promises.mkdir(path.dirname(unit()), { recursive: true });
  await fs.promises.writeFile(unit(), `[Unit]\nDescription=Prometheus on this computer\n\n[Service]\nExecStart="${node}" "${script}" run\nEnvironment="PROMETHEUS_COMPUTER_DIR=${dir}"\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`);
  const started = await run('systemctl', ['--user', 'enable', ...(startNow ? ['--now'] : []), 'prometheus-computer.service']);
  if (!started.ok) throw new ComputerError('failed', `The system did not start it: ${started.text.trim().slice(0, 200)}`);
}

export function startHidden(node: string, script: string, dir: string): void {
  const log = fs.openSync(path.join(dir, 'program.log'), 'a');
  spawn(node, [script, 'run'], { cwd: dir, detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, PROMETHEUS_COMPUTER_DIR: dir } }).unref();
  fs.closeSync(log);
}

/** Removes the login entry, and throws when it is still there. A running program is stopped separately. */
export async function turnOff(): Promise<void> {
  if (!testing()) await removeEntry().catch(() => { /* looked at below */ });
  if (!await backgroundOn()) return;
  const where = process.platform === 'win32' ? `"${NAME}" under Startup apps in Windows Settings` : process.platform === 'darwin' ? plist() : unit();
  throw new ComputerError('failed', `It is still set to start when you sign in, and the system did not let that be removed. Turn off or delete ${where}.`);
}

async function removeEntry(): Promise<void> {
  if (process.platform === 'win32') { await run('reg.exe', ['delete', RUN_KEY, '/v', NAME, '/f']); return; }
  if (process.platform === 'darwin') {
    await fs.promises.rm(plist(), { force: true });
    await run('/bin/launchctl', ['bootout', `gui/${process.getuid!()}/${LABEL}`]);
    return;
  }
  await run('systemctl', ['--user', 'disable', '--now', 'prometheus-computer.service']);
  await fs.promises.rm(unit(), { force: true });
}
