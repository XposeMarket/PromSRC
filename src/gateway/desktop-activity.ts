import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface } from 'readline';
import path from 'path';
import fs from 'fs';

// Local Windows checkout pilot. Do not impose a PowerShell dependency on packaged/headless installations.
const script = path.resolve(__dirname, '../../scripts/desktop-activity.ps1');
export function activityEnabled() { return process.platform === 'win32' && process.env.PROMETHEUS_DESKTOP_ACTIVITY !== '0' && fs.existsSync(script); }
type Lane = 'Background' | 'Foreground' | 'Browser' | 'Accessibility';
let child: ChildProcessWithoutNullStreams | undefined;
let fault = ''; // A crashed indicator must not silently clear a user's Stop.
let seq = 0;
const pending = new Map<number, (reply: string) => void>();
function connect() {
  if (fault) throw Error(fault);
  if (child) return child;
  const proc = spawn('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-STA','-File',script], { windowsHide: true, stdio: 'pipe' });
  child = proc;
  let diagnostic = '';
  proc.stderr.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-700); });
  const closed = () => { fault = 'Desktop activity indicator unavailable. Input was not sent. '+diagnostic; for (const done of [...pending.values()]) done('ERROR'); };
  proc.once('exit',closed); proc.once('error',closed); proc.stdin.on('error',closed);
  createInterface({input:proc.stdout}).on('line',line=>{const [id,status]=line.trim().split(' ');pending.get(Number(id))?.(status);});
  return proc;
}
export async function beforeComputerInput(lane: Lane, handle = 0, x?: number, y?: number) {
  if (!activityEnabled()) return;
  const proc = connect(), id = ++seq;
  const coords = Number.isFinite(x) && Number.isFinite(y) ? `${Math.round(x!)}\t${Math.round(y!)}` : '-\t-';
  await new Promise<void>((resolve,reject)=>{
    const finish=(reply:string)=>{clearTimeout(timer);pending.delete(id);if(reply==='OK')resolve();else reject(Error(reply==='STOP'?'Prometheus input paused by user. Use Resume on the desktop; do not retry another input method.':fault||'No acknowledgment from desktop indicator; input was not sent.'));};
    const timer=setTimeout(()=>finish('ERROR'),6500);pending.set(id,finish);
    proc.stdin.write(`${id}\t${lane}\t${Math.trunc(handle)||0}\t${coords}\n`,err=>{if(err)finish('ERROR');});
  });
}
