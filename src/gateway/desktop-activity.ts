import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface } from 'readline';
import { Socket } from 'node:net';
import path from 'path';
import fs from 'fs';

// Public Windows builds ship the compiled indicator alongside the native helper.
const executable = ['runtime-win', 'bin'].map(dir => path.resolve(__dirname, '../../', dir, 'prometheus-activity.exe')).find(file => fs.existsSync(file));
const script = path.resolve(__dirname, '../../scripts/desktop-activity.ps1');
export function activityEnabled() { return process.platform === 'win32'; }
type Lane = 'Background' | 'Foreground' | 'Browser' | 'Accessibility';
let child: ChildProcessWithoutNullStreams | undefined;
let fault = ''; // A crashed indicator must not silently clear a user's Stop.
let seq = 0;
const pending = new Map<number, (reply: string) => void>();
function connect() {
  if (fault) throw Error(fault);
  if (child) return child;
  if (!executable && !fs.existsSync(script)) throw Error('Desktop activity indicator missing. Repair the installation. Input was not sent.');
  const proc = spawn(executable ?? 'powershell.exe', executable ? [] : ['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','RemoteSigned','-File',script], { windowsHide: true, stdio: 'pipe' });
  child = proc;
  let diagnostic = '';
  proc.stderr.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-700); });
  const closed = () => { fault = 'Desktop activity indicator unavailable. Input was not sent. '+diagnostic; for (const done of [...pending.values()]) done('ERROR'); };
  proc.once('exit',closed); proc.once('error',closed); proc.stdin.on('error',closed);
  createInterface({input:proc.stdout}).on('line',line=>{const [id,status]=line.trim().split(' ');pending.get(Number(id))?.(status);});
  // The acknowledgment timer keeps pending input alive. An idle indicator must
  // not keep a finished client running. Closing stdin lets the helper shut down.
  proc.unref();
  for (const pipe of proc.stdio) if (pipe instanceof Socket) pipe.unref();
  return proc;
}
let foregroundUntil = 0;
export async function beforeComputerInput(lane: Lane, handle = 0, x?: number, y?: number) {
  if (!activityEnabled()) return;
  if (lane !== 'Foreground') foregroundUntil = 0;
  if (lane === 'Foreground' && Date.now() >= foregroundUntil) {
    // Give the user time to see the warning and press Stop before real input.
    await acknowledge(lane, handle, x, y);
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  await acknowledge(lane, handle, x, y);
  if (lane === 'Foreground') foregroundUntil = Date.now() + 3000;
}

async function acknowledge(lane: Lane, handle: number, x?: number, y?: number) {
  const proc = connect(), id = ++seq;
  const coords = Number.isFinite(x) && Number.isFinite(y) ? `${Math.round(x!)}\t${Math.round(y!)}` : '-\t-';
  await new Promise<void>((resolve,reject)=>{
    const finish=(reply:string)=>{clearTimeout(timer);pending.delete(id);if(reply==='OK')resolve();else reject(Error(reply==='STOP'?'Prometheus input paused by user. Use Resume on the desktop; do not retry another input method.':fault||'No acknowledgment from desktop indicator; input was not sent.'));};
    const timer=setTimeout(()=>finish('ERROR'),6500);pending.set(id,finish);
    proc.stdin.write(`${id}\t${lane}\t${Math.trunc(handle)||0}\t${coords}\n`,err=>{if(err)finish('ERROR');});
  });
}
