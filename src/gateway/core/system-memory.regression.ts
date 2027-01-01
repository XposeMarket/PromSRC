/** Run with node --import tsx src/gateway/core/system-memory.regression.ts */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DOMParser } from 'linkedom';
import { appRssMb, createSystemMemoryMeter, macUsedBytes } from './system-memory';

const GiB = 1024 ** 3;
const total = () => 8 * GiB;
const free = () => GiB / 16;
const vm = (size: number) => `Mach Virtual Memory Statistics: (page size of ${size} bytes)
Pages free: 500.
Pages inactive:  400000.
Pages speculative: 1024.
Pages wired down: ${GiB / size}.
Pages purgeable: ${GiB / 2 / size}.
File-backed pages: 700000.
Anonymous pages: ${4 * GiB / size}.
Pages stored in compressor: 345678.
Pages occupied by compressor: ${GiB / 2 / size}.`;
const ps = '  42  1 102400\n 45  44 204800\n  44 42 51200\n 43 42 10240\n 77 1 1000000\n';

async function check() {
  for (const size of [4096, 16384]) assert.equal(macUsedBytes(vm(size), total()), 5 * GiB);
  for (const invalid of ['', vm(0), vm(4096).replace('Anonymous pages', 'Other'), vm(4096).replace('131072.', '1310720.'), vm(4096).replace('262144.', '262144000.')]) {
    assert.equal(macUsedBytes(invalid, total()), undefined);
  }
  assert.equal(appRssMb(ps, 42, 45), 360, 'descendants include siblings but exclude other apps');
  assert.equal(appRssMb(ps, 77, 45), undefined, 'unrelated Electron PID');
  assert.equal(appRssMb(ps, 1, 45), undefined);
  assert.equal(appRssMb('', 42, 45), undefined);

  let time = 0;
  let calls = 0;
  let pressure = '1\n';
  let sample = vm(4096);
  const read = createSystemMemoryMeter({
    platform: 'darwin', total, free, electron: 42, gateway: 45, now: () => time,
    run: async (file, args) => {
      calls++;
      if (file.endsWith('vm_stat')) return sample;
      if (file.endsWith('sysctl')) return pressure;
      assert.deepEqual(args, ['-xo', 'pid=,ppid=,rss=']);
      return ps;
    },
  });
  const first = read();
  time += 6000;
  assert.equal(read(), first, 'one in-flight sample even on a slow host');
  const stats = await first;
  assert.deepEqual(stats, { memory_basis: 'mac_vm', memory_percent: 62.5, memory_used_gb: 5, memory_total_gb: 8, memory_pressure: 'normal', app_rss_mb: 360 });
  assert.equal(await read(), stats);
  assert.equal(calls, 3);
  for (const [code, level] of [['2', 'warning'], ['4', 'critical'], ['99', undefined], ['', undefined]] as const) {
    pressure = code;
    time += 3100;
    assert.equal((await read()).memory_pressure, level);
  }
  sample = '';
  time += 3100;
  const failed = await read();
  assert.equal(failed.memory_basis, 'mac_including_cache');
  assert.equal(failed.memory_percent, 99.21875);
  assert.equal(await read(), failed, 'failed probes are also rate limited');
  const noDesktop = createSystemMemoryMeter({ platform: 'darwin', total, free, electron: 0, run: async file => {
    assert.notEqual(file, '/bin/ps');
    return file.endsWith('sysctl') ? '4' : '';
  } });
  const partial = await noDesktop();
  assert.equal(partial.app_rss_mb, undefined);
  assert.equal(partial.memory_pressure, 'critical', 'pressure does not depend on vm_stat');
  const unexpected = async () => assert.fail('unexpected platform probe');
  const linux = createSystemMemoryMeter({ platform: 'linux', total, free, run: unexpected, windows: unexpected });
  assert.deepEqual(await linux(), { memory_percent: 99.21875, memory_used_gb: 7.9375, memory_total_gb: 8 });

  let windowsCalls = 0;
  const windows = createSystemMemoryMeter({
    platform: 'win32', total, free, electron: 42, gateway: 45, now: () => time, run: unexpected,
    windows: async (root, gateway) => {
      windowsCalls++;
      assert.deepEqual([root, gateway], [42, 45]);
      if (windowsCalls === 1) return { lowMemory: false, workingSetBytes: GiB / 2 };
      if (windowsCalls === 2) return { lowMemory: true, workingSetBytes: 0 };
      if (windowsCalls === 3) return { lowMemory: null, workingSetBytes: -1 };
      throw new Error('older or busy helper');
    },
  });
  const pending = windows();
  assert.equal(windows(), pending);
  const healthy = await pending;
  assert.deepEqual(healthy, { memory_basis: 'windows_available', memory_percent: 99.21875,
    memory_used_gb: 7.9375, memory_total_gb: 8, memory_pressure: 'normal', app_rss_mb: 512 });
  assert.equal(await windows(), healthy, 'use the Windows signal, not the high RAM percentage');
  assert.equal(windowsCalls, 1);
  time += 3100;
  const low = await windows();
  assert.equal(low.memory_pressure, 'warning');
  assert.equal(low.app_rss_mb, undefined);
  for (let i = 0; i < 2; i++) {
    time += 3100;
    const fallback = await windows();
    assert.deepEqual(fallback, { memory_basis: 'windows_available', memory_percent: 99.21875,
      memory_used_gb: 7.9375, memory_total_gb: 8 });
    assert.equal(await windows(), fallback);
  }
  assert.equal(windowsCalls, 4);
  const standalone = await createSystemMemoryMeter({ platform: 'win32', total, free, electron: NaN,
    windows: async root => ({ lowMemory: root === 0, workingSetBytes: GiB }) })();
  assert.equal(standalone.memory_pressure, 'warning');
  assert.equal(standalone.app_rss_mb, undefined);

  // Exercise the real desktop renderer without booting the whole chat shell.
  const source = readFileSync('web-ui/src/legacy-desktop-bootstrap.js', 'utf8');
  const document = new DOMParser().parseFromString('<html><body><span id="quick-system-stats" popover></span></body></html>', 'text/html');
  const panel = document.getElementById('quick-system-stats')!;
  const render = runInNewContext(source.slice(source.indexOf('function renderQuickSystemStats('), source.indexOf('let systemStatsFetchInFlight')) + '\nrenderQuickSystemStats', {
    document, fmtMemoryGb: (used: number, capacity: number) => `${used} / ${capacity} GB`,
  });
  render({ system: stats }, '7%', '63%', '--%');
  assert.equal(panel.querySelector('[data-pressure="normal"] strong')?.textContent, 'Normal');
  assert.match(panel.textContent || '', /RAM in use5 \/ 8 GB · 63%Prom \+ helpers360 MB RSS/);
  render({ system: { ...failed, app_rss_mb: undefined }, gateway_process: { rss_mb: 230 } }, '7%', '99%', '--%');
  assert.match(panel.textContent || '', /Unavailable.*incl. cache.*Gateway only230 MB RSS/);
  render({ system: healthy }, '9%', '99%', '17%');
  assert.equal(panel.children.length, 4);
  assert.match(panel.textContent || '', /Memory pressureNormalRAM in use7\.9375 \/ 8 GB · 99%Prom \+ helpers512 MB RSSCPU 9%GPU 17%/);
  assert.match(panel.querySelector('[data-pressure="normal"]')?.getAttribute('title') || '', /Windows/);
  render({ system: low, fastPath: true, gateway_process: { rss_mb: 212 } }, '9%', '99%', '0%');
  assert.match(panel.textContent || '', /Warning.*Gateway only212 MB RSSCPU 9%GPU --%/);
  render({ system: await windows(), gateway_process: { rss_mb: 212 } }, '9%', '99%', '--%');
  assert.equal(panel.querySelector('[data-pressure="unknown"] strong')?.textContent, 'Unavailable');
  assert.doesNotMatch(panel.textContent || '', /incl. cache|Prom \+ helpers/);
  render({ system: {} }, '7%', '63%', '--%');
  assert.equal(panel.textContent, 'CPU 7% • RAM 63% • GPU --%');
  for (const path of ['src/gateway/core/server.ts', 'src/gateway/routes/settings.router.ts']) {
    assert.match(readFileSync(path, 'utf8'), /readSystemMemory\(\)/, path);
  }
  console.log('PASS: macOS and Windows memory, pressure, process tree, coalescing, fallbacks and System popover');
}

check().catch(error => { console.error(error); process.exitCode = 1; });
