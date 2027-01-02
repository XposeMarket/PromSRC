import { execFile } from 'node:child_process';
import net from 'node:net';

interface ListeningSocket {
  LocalAddress: string;
  LocalPort: number;
  OwningProcess: number;
}

// Both netstat -ano and lsof -Fpn put the TCP port after the final colon.
function listener(local: string, port: number, pid: number): ListeningSocket | null {
  const separator = local.lastIndexOf(':');
  if (separator < 1 || local.slice(separator + 1) !== String(port) || !Number.isSafeInteger(pid) || pid <= 0) return null;
  return { LocalAddress: local.slice(0, separator).replace(/^\[|\]$/g, ''), LocalPort: port, OwningProcess: pid };
}

export function parseListeningSocket(output: string, port: number, windows: boolean): ListeningSocket | null {
  let pid = 0;
  for (const line of output.split(/\r?\n/)) {
    if (windows) {
      const [protocol, local, , state, owner] = line.trim().split(/\s+/);
      if (protocol !== 'TCP' || state !== 'LISTENING') continue;
      const found = listener(local, port, Number(owner));
      if (found) return found;
    } else {
      // lsof emits p<ID>, then one or more f<fd> / n<address> records for that process.
      if (line.startsWith('p')) pid = Number(line.slice(1));
      if (!line.startsWith('n') || line.includes('->')) continue;
      const found = listener(line.slice(1), port, pid);
      if (found) return found;
    }
  }
  return null;
}

// Ownership is best effort. A missing utility or restricted process table must
// not erase a valid HTTP health result or substitute the shell's PID.
export async function probeListeningSocket(port: number): Promise<ListeningSocket | null> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const windows = process.platform === 'win32';
  const command = windows ? 'netstat.exe' : process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  const args = windows ? ['-ano', '-p', 'tcp'] : ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'];
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', timeout: 3000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : parseListeningSocket(stdout, port, windows)));
  });
}

function connects(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** True when something on this machine accepts connections on the port (IPv4 or IPv6 loopback). */
export async function portAccepts(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return (await Promise.all([connects(port, '127.0.0.1'), connects(port, '::1')])).includes(true);
}

/** Wait until the port accepts connections, the process ends, or the time is up. */
export async function waitForPort(port: number, ended: () => boolean, timeoutMs = 10_000): Promise<'listening' | 'ended' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await portAccepts(port)) return 'listening';
    if (ended()) return 'ended';
    if (Date.now() >= deadline) return 'timeout';
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
