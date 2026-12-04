/**
 * Managed debug-Chrome profile ownership, fail-closed. Synthetic fixtures only:
 * child processes stand in for Chrome (a fake CDP endpoint that really listens, and
 * an idle process that only carries Chrome-like arguments), plus a stub Playwright.
 * No real Chrome, no real profile, no tabs or credentials.
 * Run: npx tsx src/gateway/browser/profile-selection.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, ChildProcess } from 'node:child_process';
import { commandLineHasUserDataDir, decideDebugPortOwner, isPrometheusDebugProcess, parseNetstatListeners, parseSsListeners, readCommandLineOption, findPrometheusDebugProcesses } from './chrome';
import { connectOrLaunchPersistentChrome } from './profiles';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom profile sel-'));
// A space in the path: Node quotes the whole --user-data-dir argument on Windows.
const profileA = path.join(root, 'Owner A', 'chrome-debug-profile');
const profileB = path.join(root, 'Owner B', 'chrome-debug-profile');
fs.mkdirSync(profileA, { recursive: true });
fs.mkdirSync(profileB, { recursive: true });
const fakeChromeScript = path.join(root, 'fake-cdp.cjs');
fs.writeFileSync(fakeChromeScript, [
  "const http = require('http');",
  "const port = Number(process.argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);",
  "http.createServer((req, res) => { res.setHeader('content-type', 'application/json');",
  "  res.end(JSON.stringify({ Browser: 'Fixture/1.0', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fixture' })); })",
  "  .listen(port, '127.0.0.1', () => console.log('ready'));",
].join('\n'));
const idleScript = path.join(root, 'idle-chrome.cjs');
fs.writeFileSync(idleScript, 'setInterval(() => {}, 1000);\n');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

// Stands in for "a Chrome already listening on the debug port" with the given profile.
function startFakeChrome(port: number, profileDir: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fakeChromeScript, `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error('fake Chrome did not start')); }, 10_000);
    child.once('error', reject);
    child.stdout!.on('data', (chunk) => {
      if (String(chunk).includes('ready')) { clearTimeout(timer); resolve(child); }
    });
  });
}

// A process with Chrome-like arguments that does NOT listen on the port.
function startIdleLookalike(port: number, profileDir: string): ChildProcess {
  return spawn(process.execPath, [idleScript, `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

function stopProcess(child: ChildProcess | null): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode) return resolve();
    child.once('exit', () => resolve());
    child.kill();
  });
}

// Stub Playwright: the attach itself is not under test, only which profile is claimed.
let reportedPid = -1, disconnected = false;
const fakePw = { chromium: { connectOverCDP: async () => ({
  newBrowserCDPSession: async () => ({ send: async () => ({ processInfo: [{ type: 'browser', id: reportedPid }] }), detach: async () => {} }),
  close: async () => { disconnected = true; },
}) } };
const mainMetadata = {
  sessionId: 'main_profile_selection_fixture',
  ownerType: 'main',
  ownerId: '',
  workspacePath: '',
  label: '',
  taskPrompt: '',
  spawnerSessionId: '',
  createdAt: 0,
  updatedAt: 0,
} as any;

function pureOwnerDecisions(port: number): void {
  const chromeLine = (dir: string, debugPort = port) => `"C:\\chrome.exe" --remote-debugging-port=${debugPort} "--user-data-dir=${dir}"`;

  // Unknown or uncertain ownership is refused, never guessed.
  const unknown = (listenerPids: number[] | null, listenerCommandLine: string | null, dir = profileA) =>
    decideDebugPortOwner({ debugPort: port, profileDir: dir, listenerPids, listenerCommandLine, platform: 'win32' });
  assert.equal(unknown(null, null).ok, false, 'unknown listener must refuse');
  assert.equal(unknown([], null).ok, false, 'no identifiable listener must refuse');
  assert.equal(unknown([7, 8], chromeLine(profileA)).ok, false, 'several listeners must refuse');
  assert.equal(unknown([7], null).ok, false, 'an unreadable listener command line must refuse');

  // Only the socket owner counts.
  assert.equal(unknown([7], chromeLine(profileA)).ok, true, 'the socket owner on the selected profile attaches');
  const other = unknown([7], chromeLine(profileB));
  assert.equal(other.ok, false, 'socket owner on another profile must refuse');
  assert.match(other.ok ? '' : other.reason, /Owner B[\s\S]*not .*Owner A/, 'refusal names the owning profile');
  assert.equal(unknown([7], `"C:\\chrome.exe" "--user-data-dir=${profileA}"`).ok, false, 'matching profile without the debug port flag must refuse');
  assert.equal(unknown([7], chromeLine(profileA, port + 1)).ok, false, 'matching profile on another debug port must refuse');

  // Exact token matching: no prefix, no sibling, and case folds only on Windows.
  const winA = 'C:\\x\\Owner A';
  assert.equal(commandLineHasUserDataDir([`--user-data-dir=${winA}`], 'C:\\x\\Owner', 'win32'), false);
  assert.equal(commandLineHasUserDataDir(['--user-data-dir=C:\\x\\Owner'], winA, 'win32'), false);
  assert.equal(commandLineHasUserDataDir(['--user-data-dir='], winA, 'win32'), false);
  assert.equal(commandLineHasUserDataDir([`--user-data-dir=${winA.toUpperCase()}`], winA, 'win32'), true);
  assert.equal(commandLineHasUserDataDir(`chrome --user-data-dir=${winA}`, winA, 'win32'), false, 'unquoted space separates arguments');
  assert.equal(commandLineHasUserDataDir(String.raw`chrome "--user-data-dir=C:\x\Owner A\\"`, winA + '\\', 'win32'), true);
  const good = chromeLine(profileA);
  for (const [line, ok] of [
    [`chrome --remote-debugging-"port"=${port} "--user-data-dir=${profileA}"`, true],
    [`chrome "  --remote-debugging-port=${port}\t" "--user-data-dir=${profileA}"`, true],
    [`--remote-debugging-port=${port} "--user-data-dir=${profileA}"`, false], // argv[0]
    [good + ' " --REMOTE-debugging-port=1 "', false],
    [good + ' --user-data-dir other', false], [good + ' --user-data-dir=other', false],
    [`chrome "--other= --remote-debugging-port=${port}" "--user-data-dir=${profileA}"`, false],
    [`chrome "extra""literal" --remote-debugging-port=${port} "--user-data-dir=${profileA}"`, false],
    [`chrome --remote-debugging-port=${port} "--user-data-dir=${profileA}\\"`, false],
  ] as const) assert.equal(unknown([7], line).ok, ok, line);
  assert.equal(commandLineHasUserDataDir(['--user-data-dir=/tmp/x-long'], '/tmp/x', 'linux'), false);
  const v6 = `TCP [::]:${port} [::]:0 LISTENING 7`, v4 = `TCP 0.0.0.0:${port} 0.0.0.0:0 LISTENING 8`;
  assert.deepEqual(parseNetstatListeners(v6, port), [7]);
  for (const extra of [v4, v4.replace('LISTENING 8', 'LISTENING ?')]) {
    assert.equal(unknown(parseNetstatListeners(`${v6}\n${extra}`, port), good).ok, false);
  }
  const args = [`--remote-debugging-port=${port}`, '--user-data-dir=/tmp/x/Owner A'];
  assert.equal(isPrometheusDebugProcess(args, port, '/tmp/x/Owner A', 'linux'), true);
  assert.equal(isPrometheusDebugProcess(args, port, '/tmp/x/owner a', 'linux'), false);
  assert.equal(parseSsListeners('LISTEN 0 8 127.0.0.1:9222 *:* users:(("chrome",pid=7,fd=9))\nLISTEN 0 8 [::1]:9222 *:*'), null);
}

async function main(): Promise<void> {
  // 1. Pure decisions: unknown owners refused, socket owner only, exact tokens.
  const port = await freePort();
  pureOwnerDecisions(port);

  // Ensure the in-app browser RPC is not configured, so the main lane is the managed Chrome.
  delete process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL;
  const previous = { CHROME_PROFILES_DIR: process.env.CHROME_PROFILES_DIR, CHROME_PROFILE: process.env.CHROME_PROFILE, CHROME_DEBUG_PORT: process.env.CHROME_DEBUG_PORT };
  process.env.CHROME_DEBUG_PORT = String(port);
  let chrome: ChildProcess | null = null;
  let idle: ChildProcess | null = null;
  try {
    // 2. Fail closed: the real socket owner is profile A, but the selection is profile B.
    chrome = await startFakeChrome(port, profileA);
    process.env.CHROME_PROFILE = profileB;
    await assert.rejects(
      connectOrLaunchPersistentChrome(fakePw, mainMetadata.sessionId, mainMetadata),
      /Owner A[\s\S]*not .*Owner B/,
      'attaching to a Chrome on another profile must be refused, not reported as profile B',
    );

    // 3. The matching selection attaches and reports the profile it really uses.
    process.env.CHROME_PROFILE = profileA;
    await assert.rejects(connectOrLaunchPersistentChrome(fakePw, mainMetadata.sessionId, mainMetadata), /connected Chrome owner/);
    assert.equal(disconnected, true);
    reportedPid = chrome.pid!;
    const matched = await connectOrLaunchPersistentChrome(fakePw, mainMetadata.sessionId, mainMetadata);
    assert.equal(matched.profileDir, profileA);
    assert.equal(matched.ownsBrowser, false);

    // 3b. An idle process with profile B arguments on the same port does not vouch for the socket owner (A).
    idle = startIdleLookalike(port, profileB);
    await new Promise((r) => setTimeout(r, 300));
    process.env.CHROME_PROFILE = profileB;
    await assert.rejects(
      connectOrLaunchPersistentChrome(fakePw, mainMetadata.sessionId, mainMetadata),
      /Owner A/,
      'a non-listening process with matching arguments must not vouch for the listener',
    );
    assert.deepEqual(await findPrometheusDebugProcesses(port, profileB), [], 'recovery must not select idle lookalikes');
    await stopProcess(idle);
    idle = null;

    // An idle lookalike's kill is refused: its disposable directory must survive the sweep.
    process.env.CHROME_PROFILES_DIR = root;
    const orphan = path.join(root, 'detached-x_scrape_refused');
    fs.mkdirSync(orphan);
    idle = startIdleLookalike(port, orphan);
    const { sweepOrphanedXScrapeChromes } = await import('../browser-tools.js');
    assert.deepEqual(await sweepOrphanedXScrapeChromes(), { killed: 0, removedProfiles: 0 });
    assert.ok(fs.existsSync(orphan), 'refused kill must keep the profile');

    // 4. No stale verification: Chrome A exits, Chrome B takes the same port.
    await stopProcess(chrome);
    chrome = await startFakeChrome(port, profileB);
    process.env.CHROME_PROFILE = profileB;
    reportedPid = chrome.pid!;
    const reselected = await connectOrLaunchPersistentChrome(fakePw, mainMetadata.sessionId, mainMetadata);
    assert.equal(reselected.profileDir, profileB, 'a new owner on the port is verified fresh');
    process.env.CHROME_PROFILE = profileA;
    await assert.rejects(
      connectOrLaunchPersistentChrome(fakePw, mainMetadata.sessionId, mainMetadata),
      /Owner B/,
      'after switching the selection back to A, the earlier verification of B must not be reused',
    );
  } finally {
    await stopProcess(idle);
    await stopProcess(chrome);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete (process.env as any)[key];
      else (process.env as any)[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log('PASS managed Chrome profile ownership: unknown owners refused, only the OS socket owner counts, exact profile tokens, no reuse across owners.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

// Kernel argv keeps boundaries, including whitespace and literal quote characters.
assert.equal(readCommandLineOption(['--other=tag --user-data-dir=/tmp/a'], '--user-data-dir'), '');
assert.equal(readCommandLineOption(['--user-data-dir=/tmp/a"b'], '--user-data-dir'), '/tmp/a"b');
