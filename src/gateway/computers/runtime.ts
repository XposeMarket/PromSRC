/**
 * Connects ComputerHome to the running gateway: config, key storage, approval
 * cards, the connection endpoint and the join download. Off unless
 * `computers.enabled` is true; while off there is no endpoint and no tool.
 */
import fs from 'fs';
import { startRemoteApprovalWait } from '../observability/turn-trace';
import path from 'path';
import os from 'os';
import type { Server as HttpServer } from 'http';
import { Router } from 'express';
import { WebSocketServer } from 'ws';
import { getConfig } from '../../config/config';
import { getVault } from '../../security/vault';
import { appendAuditEntry } from '../audit-log';
import { takeOwnerVerification } from '../approval-actions';
import { ownerSurfaceState } from '../routes/secure-access.router';
import { noteToolProgress, openToolWait } from '../chat/main-chat-execution-owner';
import { getApprovalQueue, serializeApprovalForClient } from '../verification-flow';
import { HANDED_OVER, ComputerHome, type ApprovalCard } from './home';
import { CONNECT_PATH, ComputerError, MAX_FRAME_BYTES, generateKeys, normalizeEndpoint, sha256, type KeyPair } from './protocol';
import { computersEnabled, setKnownComputers } from './tool-def';

// Reserved vault namespace: config, MCP and model tools cannot read or write it.
const HOME_KEY = 'secure.access.computers.home-key';
const WORKFLOWS_KEY = 'secure.access.computers.workflows';
const CALLER = 'secure-access';
const APPROVAL_TTL_MS = 30 * 60_000;


/** Where other computers reach this one. Set by the owner, never by a model. */
export function homeEndpoint(): string {
  const config = getConfig().getConfig() as any;
  const remote = config?.gateway?.remoteAccess;
  const endpoint = String(config?.computers?.endpoint || (remote?.enabled ? remote.publicUrl : '') || '').trim();
  if (!endpoint) throw new ComputerError('no_endpoint', 'Other computers have no address to reach this one yet. Turn on remote access in Settings, or set computers.endpoint to an HTTPS address.');
  return normalizeEndpoint(endpoint);
}

function savedHomeKeys(): KeyPair | null {
  const saved = getVault(getConfig().getConfigDir()).get(HOME_KEY, CALLER)?.expose();
  return saved ? JSON.parse(saved) : null;
}
/** Whether this is the key of this Prometheus itself. Also while using other computers is turned off. */
export const isOwnHomeKey = (publicKey: string): boolean => savedHomeKeys()?.publicKey === publicKey;
function homeKeys(): KeyPair {
  const saved = savedHomeKeys();
  if (saved) return saved;
  const keys = generateKeys();
  getVault(getConfig().getConfigDir()).set(HOME_KEY, JSON.stringify(keys), CALLER);
  return keys;
}

/** Which approved workflows count. In the vault, so editing the state file cannot add one or bring one back. */
const activeWorkflows = {
  get: (): string[] => { const saved = getVault(getConfig().getConfigDir()).get(WORKFLOWS_KEY, CALLER)?.expose(); return saved ? JSON.parse(saved) : []; },
  set: (ids: string[]): void => { getVault(getConfig().getConfigDir()).set(WORKFLOWS_KEY, JSON.stringify(ids), CALLER); },
};

const broadcast = (event: object): void => { try { require('../comms/broadcaster').broadcastWS(event); } catch { /* no client is connected */ } };

function audit(event: string, details: Record<string, unknown>): void {
  try { appendAuditEntry({ sessionId: details.chatId, actionType: 'tool_call', toolName: 'computer_ops', toolArgs: { event, ...details }, resultSummary: event } as any); } catch { /* best effort */ }
}

/** Shows the card and resolves true only for an approval that carried owner proof. Rejects when nobody answered in time, which is not a no. */
export async function requestOwnerApproval(card: ApprovalCard, signal: AbortSignal, onAsked?: (approvalId: string) => void): Promise<boolean> {
  if (signal.aborted) return false;
  const queue = getApprovalQueue();
  const record = queue.create({
    sessionId: card.chatId, originType: card.from ? 'background_task' : 'main_chat', originLabel: card.from || 'Main Chat', toolName: 'computer_ops', toolArgs: {}, approvalKind: 'remote_computer',
    remoteComputer: { type: card.type, title: card.title, summary: card.summary, note: card.note, detail: card.detail, facts: card.facts, files: card.files },
    action: card.title, reason: card.summary, policyTier: 'commit', riskScore: 7, affectedSystems: [],
  });
  broadcast({ type: 'approval_created', sessionId: card.chatId, approvalId: record.id, summary: card.title, toolName: 'computer_ops', approval: serializeApprovalForClient(record) });
  const cancel = (): void => { queue.resolve(record.id, false, 'policy:turn_aborted'); };
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => queue.resolve(record.id, false, 'policy:timeout'), APPROVAL_TTL_MS);
  timer.unref();
  const finishWait = startRemoteApprovalWait();
  try {
    const answered = new Promise<boolean>((resolve) => queue.onResolve(record.id, (approved) => resolve(approved && takeOwnerVerification(record.id))));
    onAsked?.(record.id);
    const answer = await answered;
    finishWait();
    const now = queue.get(record.id) || record;
    broadcast({ type: answer ? 'approval_approved' : 'approval_denied', sessionId: card.chatId, approvalId: record.id, summary: card.title, approval: serializeApprovalForClient(now) });
    if (!answer && now.resolvedBy === 'policy:timeout') throw new ComputerError('not_answered', `Nobody answered the approval card within ${APPROVAL_TTL_MS / 60_000} minutes, so nothing was done. That is not a no: ask again when the owner is there.`);
    return answer;
  } finally {
    finishWait();
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

const SYSTEMS: Record<string, string> = { win32: 'Windows', darwin: 'Mac', linux: 'Linux' };
function whoIsOnline(home: ComputerHome): string {
  const now = home.list().map((device) => `${device.name} (${SYSTEMS[device.descriptor.platform] || device.descriptor.platform}) ${device.paused ? 'paused by the owner' : device.online ? 'online' : 'offline'}`);
  return now.length ? `Other computers for computer_ops: ${now.join(', ')}.` : '';
}

let starting: Promise<ComputerHome> | null = null;
let ending: Promise<void> | null = null;
let handedOver = false;
export function getComputerHome(): Promise<ComputerHome> {
  if (!computersEnabled()) return Promise.reject(new ComputerError('disabled', 'Using other computers is turned off.'));
  // Turned on again while the last one is still closing: both would write the same records.
  if (ending) return ending.then(getComputerHome);
  if (handedOver && !starting) return Promise.reject(new ComputerError('restarting', HANDED_OVER));
  starting ||= (async () => {
    const config = getConfig();
    const workspace = String((config.getConfig() as any)?.workspace?.path || '').trim();
    const home: ComputerHome = new ComputerHome({
      stateFile: path.join(config.getConfigDir(), 'computers', 'home.json'), resultsDir: path.join(workspace, 'computer-jobs'),
      keys: homeKeys(), name: os.hostname(), requestApproval: requestOwnerApproval, audit, activeWorkflows, screenHelper, progress: (chatId) => noteToolProgress(chatId),
      waiting: (chatId, ms) => { const wait = openToolWait(chatId); wait.until(ms); return wait.close; },
      program: () => { const program = executorBundle(); return program ? { data: Buffer.from(program.text), sha256: program.hash } : null; },
      onComputers: (computers) => setKnownComputers(computers, () => whoIsOnline(home)),
    });
    await home.load();
    return home;
  })().catch((error) => { starting = null; throw error; });
  return starting;
}

const helpers = new Map<string, { data: Buffer; sha256: string } | null>();
/** Built for Intel and AMD. Elsewhere the Prometheus app installed there brings its own. */
export function screenHelper({ platform, arch }: { platform: string; arch: string }): { data: Buffer; sha256: string } | null {
  if (arch !== 'x64' || (platform !== 'win32' && platform !== 'darwin')) return null;
  const known = helpers.get(platform);
  if (known !== undefined) return known;
  const name = platform === 'win32' ? 'prometheus-desktop-helper.exe' : 'prometheus-desktop-helper';
  let found: { data: Buffer; sha256: string } | null = null;
  for (const dir of [String((process as any).resourcesPath || ''), path.join(__dirname, '..', '..', '..', 'bin'), path.join(process.cwd(), 'bin')]) {
    try {
      const data = dir ? fs.readFileSync(path.join(dir, name)) : Buffer.alloc(0);
      // The Mac file may be one for Apple chips.
      if (data.length && (platform === 'win32' || (data.readUInt32LE(0) === 0xfeedfacf && data.readUInt32LE(4) === 0x01000007))) { found = { data, sha256: sha256(data) }; break; }
    } catch { /* try the next place */ }
  }
  helpers.set(platform, found);
  return found;
}

let bundle: { text: string; hash: string } | null = null;
export function executorBundle(): { text: string; hash: string } | null {
  if (bundle) return bundle;
  for (const file of [path.join(__dirname, 'executor-bundle.cjs'), path.join(__dirname, '..', '..', '..', 'dist', 'gateway', 'computers', 'executor-bundle.cjs')]) {
    try { const text = fs.readFileSync(file, 'utf8'); bundle = { text, hash: sha256(text) }; return bundle; } catch { /* try the next place */ }
  }
  return null;
}

/**
 * The lines to paste on the computer to add. Neither follows redirects: one could
 * lead anywhere, including off HTTPS. The parentheses matter: through a pipe,
 * Windows PowerShell runs what came with a redirect before it reports the error.
 */
export const joinLines = (join: { id: string; endpoint: string }): { posix: string; windows: string } => ({
  posix: `curl -fsS ${join.endpoint}/api/computers/join/${join.id} | sh`,
  windows: `iex (irm -MaximumRedirection 0 -ErrorAction Stop '${join.endpoint}/api/computers/join/${join.id}/windows')`,
});

/** Wrapped in a function on every system, so a cut-off download runs nothing. */
export function joinScript(input: { endpoint: string; homeKey: string; joinId: string; bundleHash: string; windows?: boolean }): string {
  for (const value of [input.homeKey, input.joinId, input.bundleHash]) if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new ComputerError('failed', 'Invalid join details.');
  const endpoint = normalizeEndpoint(input.endpoint);
  // Runs through iex in the owner's own window: "exit" would close it, and Windows PowerShell drops double quotes inside arguments.
  if (input.windows) return `# Lets a Prometheus Home run jobs you approve on this computer.
# To undo: & "$env:USERPROFILE\\.prometheus-computer\\start.cmd" leave
function Join-PrometheusHome {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $base = '${endpoint}'
  $dir = Join-Path $env:USERPROFILE '.prometheus-computer'
  $start = '& "$env:USERPROFILE\\.prometheus-computer\\start.cmd"'
  if ($env:PROMETHEUS_COMPUTER_DIR) { $dir = $env:PROMETHEUS_COMPUTER_DIR; $start = '& "$env:PROMETHEUS_COMPUTER_DIR\\start.cmd"' }
  if (Test-Path -LiteralPath (Join-Path $dir 'identity.json')) { Write-Host "This computer already belongs to a Prometheus Home. To leave it first, run: $start leave" -ForegroundColor Red; return }
  $node = $null
  $found = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  foreach ($c in @($found, "$env:ProgramFiles\\nodejs\\node.exe", "$env:LOCALAPPDATA\\Programs\\Prometheus\\resources\\node\\node.exe", "$env:ProgramFiles\\Prometheus\\resources\\node\\node.exe")) {
    if (-not $c -or -not (Test-Path -LiteralPath $c)) { continue }
    try { & $c -e "process.exit(Number(process.versions.node.split('.')[0])>=20?0:1)"; if ($LASTEXITCODE -eq 0) { $node = $c; break } } catch { }
  }
  if (-not $node) { Write-Host 'This needs the Prometheus app, or Node.js 20 or newer, on this computer.' -ForegroundColor Red; return }
  if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'This window is running as administrator, so jobs would be too. To avoid that, close it and use a normal PowerShell window.' -ForegroundColor Yellow
  }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $new = Join-Path $dir 'executor.new'
  $program = Join-Path $dir 'executor.cjs'
  Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri "$base/api/computers/executor.cjs" -OutFile $new
  # Checked with Node: Windows PowerShell can lose Get-FileHash when PowerShell 7 is installed too.
  & $node -e "const c=require('crypto'),f=require('fs');process.exit(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex')===process.argv[2]?0:1)" $new '${input.bundleHash}'
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $new -Force; Write-Host 'The download was incomplete or altered. Nothing was installed.' -ForegroundColor Red; return
  }
  Move-Item -LiteralPath $new -Destination $program -Force
  # A batch file cannot hold every account name, so the profile folder is looked up when it runs.
  $saved = $node.Replace('%', '%%')
  if ($node.StartsWith($env:USERPROFILE + '\\', 'OrdinalIgnoreCase')) { $saved = '%USERPROFILE%' + $node.Substring($env:USERPROFILE.Length).Replace('%', '%%') }
  Set-Content -LiteralPath (Join-Path $dir 'start.cmd') -Encoding Oem -Value @('@echo off', ('"' + $saved + '" "%~dp0executor.cjs" %*'))
  Write-Host "To connect again later, run: $start"
  Write-Host "To stay connected without a window, run after joining: $start background on"
  & $node $program join --home $base --key '${input.homeKey}' --code '${input.joinId}'
}
Join-PrometheusHome
`;
  return `#!/bin/sh
# Lets a Prometheus Home run jobs you approve on this computer.
# To undo: ~/.prometheus-computer/start leave
set -eu
umask 077
main() {
  home='${endpoint}'
  dir="\${PROMETHEUS_COMPUTER_DIR:-$HOME/.prometheus-computer}"
  if [ -e "$dir/identity.json" ]; then echo "This computer already belongs to a Prometheus Home. To leave it first, run: $dir/start leave" >&2; exit 1; fi
  node=''
  for c in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node /Applications/Prometheus.app/Contents/Resources/node/node "$HOME/Applications/Prometheus.app/Contents/Resources/node/node"; do
    if [ -n "$c" ] && [ -x "$c" ] && "$c" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20?0:1)' >/dev/null 2>&1; then node="$c"; break; fi
  done
  if [ -z "$node" ]; then echo 'This needs the Prometheus app, or Node.js 20 or newer, on this computer.' >&2; exit 1; fi
  mkdir -p "$dir"
  curl -fsS "$home/api/computers/executor.cjs" -o "$dir/executor.new"
  if ! "$node" -e 'const c=require("crypto"),f=require("fs");process.exit(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex")===process.argv[2]?0:1)' "$dir/executor.new" '${input.bundleHash}'; then
    rm -f "$dir/executor.new"; echo 'The download was incomplete or altered. Nothing was installed.' >&2; exit 1
  fi
  mv "$dir/executor.new" "$dir/executor.cjs"
  printf '#!/bin/sh\\nexec "%s" "%s/executor.cjs" "$@"\\n' "$node" "$dir" > "$dir/start"
  chmod 700 "$dir/start"
  echo "To connect again later, run: $dir/start"
  echo "To stay connected without a window, run after joining: $dir/start background on"
  exec "$node" "$dir/executor.cjs" join --home "$home" --key '${input.homeKey}' --code '${input.joinId}'
}
main
`;
}

/**
 * Mounted before gateway sign-in, because the joining computer has no account
 * here. Serves only public program text, and only while a join code is open.
 */
export const computersRouter = Router();
computersRouter.get(['/api/computers/join/:id', '/api/computers/join/:id/windows', '/api/computers/executor.cjs'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/plain');
  try {
    const home = await getComputerHome();
    const id = String(req.params.id || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const program = executorBundle();
    if (!program || !home.hasOpenJoin(req.params.id === undefined ? undefined : id)) { res.status(404).send("echo 'This join code is not valid or has expired. Ask Prometheus for a new one.' >&2; exit 1\n"); return; }
    res.send(req.params.id === undefined ? program.text : joinScript({ endpoint: home.joinEndpoint(id), homeKey: home.homeKey, joinId: id, bundleHash: program.hash, windows: req.path.endsWith('/windows') }));
  } catch { res.status(404).send("echo 'Prometheus is not accepting other computers right now.' >&2; exit 1\n"); }
});
/** What the desktop's native approval window shows. It reads the card from here, not from the page. Needs owner proof. */
computersRouter.get('/api/approvals/:id/owner-view', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!ownerSurfaceState(req).canApprove) { res.status(403).json({ success: false, error: 'OWNER_SURFACE_REQUIRED' }); return; }
  const record = getApprovalQueue().get(req.params.id);
  if (record?.status !== 'pending' || !record.remoteComputer) { res.status(404).json({ success: false, error: 'Approval not found' }); return; }
  res.json(record.remoteComputer);
});
export const executorAvailable = (): boolean => executorBundle() !== null;

export function attachComputers(server: HttpServer): { close: () => void } {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  // The first turn after a start should know which computers there are, also when none has connected yet.
  if (computersEnabled()) void getComputerHome().catch((error) => console.warn('[computers] not available:', error?.message || error));
  server.on('upgrade', (req, socket, head) => {
    if (String(req.url || '').split('?', 1)[0] !== CONNECT_PATH) return;
    // Browsers always send Origin; the executor never does.
    if (!computersEnabled() || req.headers.origin) { socket.destroy(); return; }
    getComputerHome().then(
      (home) => sockets.handleUpgrade(req, socket, head, (ws) => home.accept(ws)),
      (error) => { console.warn('[computers] not available:', error?.message || error); socket.destroy(); },
    );
  });
  return { close: () => { for (const client of sockets.clients) client.terminate(); sockets.close(); } };
}

/** For after the setting was turned off: ends all work and every connection, and keeps the records. */
export function turnOffComputers(): Promise<void> {
  ending ||= (async () => {
    const home = await starting?.catch(() => null);
    try { await home?.stopAll(); } finally { await home?.close(); }
  })().finally(() => { starting = null; ending = null; });
  return ending;
}

/** Before the new gateway starts, while this one still finishes running turns. The records are its own from then on. */
export async function handOverComputers(): Promise<void> {
  handedOver = true;
  const home = await starting?.catch(() => null);
  await home?.handOver();
}

/** Records settle and connections close before the gateway goes down. */
export async function stopComputers(): Promise<void> {
  const home = await starting?.catch(() => null);
  await home?.close();
}
