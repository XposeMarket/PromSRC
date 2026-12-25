/**
 * Regression: stable explicit UIA snapshot paging + lean semantic find_and_act.
 *
 *   npx tsx src/gateway/desktop/accessibility-snapshot.regression.ts
 *   PROM_UIA_LIVE=1 npx tsx src/gateway/desktop/accessibility-snapshot.regression.ts   (Windows: adds a real WinForms window)
 *
 * Unit part runs anywhere: it seeds snapshots directly and injects a window
 * resolver, so no UI Automation walk happens. The live part spawns a harmless
 * throwaway WinForms window, never touches the user's apps.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  desktopAccessibilitySnapshots,
  readDesktopAccessibilitySnapshotPage,
  renderDesktopAccessibilityPage,
  selectDesktopAccessibilityTarget,
  validateDesktopAccessibilitySnapshot,
  desktopAccessibilityAction,
  desktopGetAccessibilityState,
  desktopAccessibilityFindAndAct,
  desktopAccessibilityTargetIntent,
  type DesktopAccessibilityNode,
  type DesktopAccessibilitySnapshot,
} from './accessibility';
import { createDesktopWindowToken, windowIdForHandle } from './window-core';
import { markDesktopWindowChanged, getDesktopWindowGeneration, registerDesktopPacket } from './state';
import { desktopWindowClick } from './window-mid';
import { classifyFinalActionTarget } from '../final-action-gate';

const W = { handle: 111, pid: 5001, processStartTime: 1_725_000_000_001, title: 'Target', left: 0, top: 0, width: 800, height: 600 } as any;
const W2 = { handle: 222, pid: 5002, processStartTime: 1_725_000_000_002, title: 'Other', left: 0, top: 0, width: 800, height: 600 } as any;
const tokenW = createDesktopWindowToken(W);
const tokenW2 = createDesktopWindowToken(W2);

let resolverCalls = 0;
let liveWindow: any = W;
const resolver: any = async (selector: any) => {
  resolverCalls++;
  const ok = (window: any) => ({ ok: true, window, context: { windows: [liveWindow, W2], activeWindow: null } });
  if (selector.window_token) {
    if (selector.window_token === tokenW) return liveWindow ? ok(liveWindow) : { ok: false, code: 'STALE_WINDOW', message: 'The window referenced by window_token is no longer open.' };
    if (selector.window_token === tokenW2) return ok(W2);
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'bad token' };
  }
  if (selector.window_id === 'win_111' || selector.window_handle === 111 || selector.title === 'Target') return ok(liveWindow);
  if (selector.window_id === 'win_222' || selector.title === 'Other') return ok(W2);
  return { ok: false, code: 'WINDOW_NOT_FOUND', message: 'No window matched.' };
};

function node(index: number, extra: Partial<DesktopAccessibilityNode> = {}): DesktopAccessibilityNode {
  return {
    elementId: `uia_test_${index}`, index, parentIndex: index === 0 ? null : 0, depth: index === 0 ? 0 : 1,
    runtimeId: `42.${index}`, role: 'Button', name: `Item ${index}`, automationId: `auto_${index}`, className: '',
    enabled: true, focused: false, offscreen: false, bounds: { x: index, y: index, width: 10, height: 10 }, patterns: ['invoke'],
    ...extra,
  };
}

function seed(stateId: string, opts: { session?: string; count?: number; capturedAt?: number; generation?: number } = {}): DesktopAccessibilitySnapshot {
  const nodes = Array.from({ length: opts.count ?? 250 }, (_, i) => node(i));
  const snapshot: DesktopAccessibilitySnapshot = {
    stateId, windowToken: tokenW, windowId: windowIdForHandle(W.handle), handle: W.handle,
    capturedAt: opts.capturedAt ?? Date.now(), windowGeneration: 0, accessibilityGeneration: opts.generation ?? 0,
    nodes, sessionId: opts.session ?? 'sess-a',
    meta: { truncated: false, captureErrors: [], chromium: true, walkedDepth: 14, maxNodes: 500, surfaceClassification: 'structured', captureMs: 321 },
  };
  desktopAccessibilitySnapshots.set(stateId, snapshot);
  return snapshot;
}

const isError = (s: string, code: string) => s.startsWith(`ERROR: [${code}]`);
let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  liveWindow = W;
  resolverCalls = 0;
  desktopAccessibilitySnapshots.clear();
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

async function main(): Promise<void> {
await test('explicit state_id pages one stable snapshot without re-walking', async () => {
  const snap = seed('uia_state_a');
  const seen: string[] = [];
  let cursor: number | null = 0;
  let pages = 0;
  while (cursor != null) {
    const out = JSON.parse(await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_a', cursor, limit: 100, sessionId: 'sess-a' }, { resolveWindow: resolver }));
    assert.equal(out.ok, true);
    assert.equal(out.state_id, 'uia_state_a', 'every page must report the same snapshot');
    assert.equal(out.node_count, 250);
    assert.equal(out.snapshot_reused, true);
    assert.equal(out.capture_ms, undefined, 'a reused page must not claim a capture');
    if (out.next_cursor != null) assert.deepEqual(out.next_page, { state_id: 'uia_state_a', cursor: out.next_cursor });
    else assert.equal(out.next_page, undefined);
    for (const n of out.nodes) seen.push(n.element_id);
    cursor = out.next_cursor;
    pages++;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen, snap.nodes.map((n) => n.elementId), 'pages must concatenate to the snapshot with no gaps or duplicates');
  assert.equal(desktopAccessibilitySnapshots.size, 1, 'paging must not create new snapshots');
  assert.equal(resolverCalls, 3, 'one cheap live-window identity check per page, no capture');
});

await test('cursor equal to node_count returns an empty last page; past the end fails', async () => {
  seed('uia_state_b');
  const end = JSON.parse(await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_b', cursor: 250, sessionId: 'sess-a' }, { resolveWindow: resolver }));
  assert.equal(end.returned_count, 0);
  assert.equal(end.next_cursor, null);
  const past = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_b', cursor: 251, sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(past, 'INVALID_ARGUMENT'), past);
});

await test('unknown or pruned state_id fails closed', async () => {
  const out = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_missing', sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(out, 'STATE_STALE'), out);
  assert.equal(resolverCalls, 0);
});

await test('another session cannot page or act on a snapshot (and cannot evict it)', async () => {
  seed('uia_state_c', { session: 'sess-a' });
  for (const other of ['sess-b', '', undefined]) {
    const out = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_c', sessionId: other }, { resolveWindow: resolver });
    assert.ok(isError(out, 'STATE_STALE'), out);
    assert.ok(!out.includes('uia_test_'), 'must not leak another session\'s nodes');
  }
  const act = await desktopAccessibilityAction({ state_id: 'uia_state_c', element_id: 'uia_test_3', action: 'invoke', sessionId: 'sess-b' });
  assert.ok(isError(act, 'STATE_STALE'), act);
  assert.ok(desktopAccessibilitySnapshots.has('uia_state_c'), 'a foreign session must not delete the owner\'s snapshot');
  assert.equal(resolverCalls, 0);
  assert.equal(validateDesktopAccessibilitySnapshot('uia_state_c', desktopAccessibilitySnapshots.get('uia_state_c'), 'sess-a'), null);
});

await test('expired snapshot is refused and dropped', async () => {
  seed('uia_state_d', { capturedAt: Date.now() - 10 * 60_000 });
  const out = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_d', sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(out, 'STATE_STALE'), out);
  assert.equal(desktopAccessibilitySnapshots.has('uia_state_d'), false);
});

await test('window accessibility change (e.g. a semantic action) invalidates paging', async () => {
  seed('uia_state_e');
  const page = JSON.parse(await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_e', sessionId: 'sess-a' }, { resolveWindow: resolver }));
  const generation = markDesktopWindowChanged(W, 'accessibility_invoke', { visual: true, accessibility: true });
  // Re-seed at the new generation for the next test's baseline is not needed: verify the old one is stale.
  const out = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_e', cursor: page.next_cursor, sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(out, 'STATE_STALE'), out);
  assert.ok(out.includes('accessibility_invoke'), 'the failure names what invalidated the snapshot');
  assert.equal(desktopAccessibilitySnapshots.has('uia_state_e'), false);
  // A snapshot captured at the current generation is fine again.
  seed('uia_state_e2', { generation: generation.accessibility });
  const fresh = JSON.parse(await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_e2', sessionId: 'sess-a' }, { resolveWindow: resolver }));
  assert.equal(fresh.ok, true);
});

await test('closed window or recycled HWND refuses the snapshot', async () => {
  const gen = getDesktopWindowGeneration(W).accessibility;
  seed('uia_state_f', { generation: gen });
  liveWindow = { ...W, pid: 9999, processStartTime: 1_725_999_999_999 }; // same HWND, different process
  const recycled = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_f', sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(recycled, 'STALE_WINDOW'), recycled);
  assert.equal(desktopAccessibilitySnapshots.has('uia_state_f'), false);
  liveWindow = null;
  seed('uia_state_g', { generation: gen });
  const closed = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_g', sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(closed, 'STALE_WINDOW'), closed);
  assert.equal(desktopAccessibilitySnapshots.has('uia_state_g'), false);
});

await test('selector supplied with state_id must name the same window', async () => {
  const gen = getDesktopWindowGeneration(W).accessibility;
  seed('uia_state_h', { generation: gen });
  const wrong = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_h', selector: { title: 'Other' }, sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(wrong, 'INVALID_ARGUMENT'), wrong);
  assert.ok(wrong.includes('win_222'));
  const wrongToken = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_h', selector: { window_token: tokenW2 }, sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(wrongToken, 'INVALID_ARGUMENT'), wrongToken);
  const missing = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_h', selector: { title: 'Missing' }, sessionId: 'sess-a' }, { resolveWindow: resolver });
  assert.ok(isError(missing, 'WINDOW_NOT_FOUND'), missing);
  for (const selector of [{ window_id: 'win_111' }, { window_token: tokenW }, { title: 'Target' }, { title: '' }]) {
    const ok = JSON.parse(await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_h', selector, sessionId: 'sess-a' }, { resolveWindow: resolver }));
    assert.equal(ok.ok, true, JSON.stringify(selector));
  }
  assert.ok(desktopAccessibilitySnapshots.has('uia_state_h'), 'a selector mismatch must not evict the snapshot');
});

await test('window change during the awaited liveness lookup is caught by the post-lookup recheck', async () => {
  seed('uia_state_race', { generation: getDesktopWindowGeneration(W).accessibility });
  const racingResolver: any = async (selector: any, ctx: any) => {
    markDesktopWindowChanged(W, 'race_change', { accessibility: true });
    return resolver(selector, ctx);
  };
  const out = await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_race', sessionId: 'sess-a' }, { resolveWindow: racingResolver });
  assert.ok(isError(out, 'STATE_STALE') && out.includes('race_change'), out);
  assert.equal(desktopAccessibilitySnapshots.has('uia_state_race'), false);
});

await test('a selector equal to the snapshot token costs no second window lookup', async () => {
  seed('uia_state_tok', { generation: getDesktopWindowGeneration(W).accessibility });
  const out = JSON.parse(await readDesktopAccessibilitySnapshotPage({ state_id: 'uia_state_tok', selector: { window_token: tokenW }, sessionId: 'sess-a' }, { resolveWindow: resolver }));
  assert.equal(out.ok, true);
  assert.equal(resolverCalls, 1);
});

await test('render: compact default vs full nodes, fresh capture advertises next_page and capture_ms', () => {
  const snap = seed('uia_state_i', { count: 5 });
  const compact = JSON.parse(renderDesktopAccessibilityPage(snap, { limit: 2 }, { snapshot_reused: false }));
  assert.deepEqual(Object.keys(compact.nodes[0]).sort(), ['automation_id', 'element_id', 'name', 'patterns', 'role']);
  assert.deepEqual(compact.next_page, { state_id: 'uia_state_i', cursor: 2 });
  assert.equal(compact.capture_ms, 321);
  assert.equal(compact.chromium, true);
  const full = JSON.parse(renderDesktopAccessibilityPage(snap, { compact: false }));
  assert.equal(full.returned_count, 5, 'compact:false defaults to the whole snapshot');
  assert.equal(full.nodes[1].parent_index, 0);
  assert.deepEqual(full.nodes[1].bounds, { x: 1, y: 1, width: 10, height: 10 });
});

await test('semantic target selection keeps canonical matching, ambiguity and ancestor promotion', () => {
  const nodes: DesktopAccessibilityNode[] = [
    node(0, { role: 'Window', name: 'App', patterns: [] }),
    node(1, { role: 'ListItem', name: '', automationId: '', patterns: ['invoke', 'select'], parentIndex: 0 }),
    node(2, { role: 'Text', name: '  Compare Computer Use Skills  ', automationId: '', patterns: [], parentIndex: 1, depth: 2 }),
    node(3, { role: 'Button', name: 'Save', automationId: 'saveTop', patterns: ['invoke'] }),
    node(4, { role: 'MenuItem', name: 'Save', automationId: 'saveMenu', patterns: ['invoke'] }),
    node(5, { role: 'Edit', name: 'Search', automationId: 'q', patterns: ['set_value'] }),
  ];
  const exact = selectDesktopAccessibilityTarget(nodes, { name: 'search', action: 'set_value' });
  assert.ok(exact.ok && exact.target.elementId === 'uia_test_5', 'trimmed case-insensitive exact name');
  const ambiguous = selectDesktopAccessibilityTarget(nodes, { name: 'Save', action: 'invoke' });
  assert.ok(!ambiguous.ok && isError(ambiguous.result, 'INVALID_ARGUMENT') && ambiguous.result.includes('saveMenu'), 'ambiguity must fail with candidates');
  const byRole = selectDesktopAccessibilityTarget(nodes, { name: 'Save', role: 'button', action: 'invoke' });
  assert.ok(byRole.ok && byRole.target.automationId === 'saveTop');
  const byAuto = selectDesktopAccessibilityTarget(nodes, { automation_id: 'SAVEMENU', action: 'invoke' });
  assert.ok(byAuto.ok && byAuto.target.elementId === 'uia_test_4');
  const exactPartial = selectDesktopAccessibilityTarget(nodes, { name: 'compare computer', action: 'invoke' });
  assert.ok(!exactPartial.ok && isError(exactPartial.result, 'ELEMENT_NOT_FOUND'), 'exact mode must not partially match');
  const contains = selectDesktopAccessibilityTarget(nodes, { name: 'compare computer', match_mode: 'contains', action: 'invoke' });
  assert.ok(contains.ok && contains.target.elementId === 'uia_test_1', 'Text label promoted to the invokable ListItem ancestor');
  const focus = selectDesktopAccessibilityTarget(nodes, { name: 'compare computer', match_mode: 'contains', action: 'focus' });
  assert.ok(focus.ok && focus.target.elementId === 'uia_test_2', 'focus does not promote');
  const noAncestor = selectDesktopAccessibilityTarget(nodes, { name: 'search', action: 'toggle' });
  assert.ok(noAncestor.ok && noAncestor.target.elementId === 'uia_test_5', 'no promotion target keeps the match (action then reports ACTION_UNSUPPORTED)');
  const cyclic = [node(0, { parentIndex: 1, patterns: [] }), node(1, { parentIndex: 0, patterns: [], name: 'Loop' })];
  const loop = selectDesktopAccessibilityTarget(cyclic, { name: 'Loop', action: 'invoke' });
  assert.ok(loop.ok, 'a malformed parent cycle must terminate');
});

await test('source contract: find_and_act works in memory; executor forwards state_id, session and match_mode; FindFirst re-find', () => {
  const src = fs.readFileSync(path.join(__dirname, 'accessibility.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function desktopAccessibilityFindAndAct'), src.indexOf('/** Act on a specific node'));
  assert.ok(fn.length > 100);
  assert.ok(!fn.includes('JSON.parse') && !fn.includes('desktopGetAccessibilityState('), 'find_and_act must not render/parse a full state response');
  assert.ok(fn.includes('captureDesktopAccessibilitySnapshot(') && fn.includes('selectDesktopAccessibilityTarget('));
  assert.ok(src.includes('RuntimeIdProperty') && src.includes('.FindFirst([System.Windows.Automation.TreeScope]::Subtree'), 'provider-side RuntimeId lookup');
  const handler = fs.readFileSync(path.join(__dirname, '..', 'agents-runtime', 'handlers', 'browser-desktop.ts'), 'utf8');
  const stateCase = handler.slice(handler.indexOf("case 'desktop_get_accessibility_state'"), handler.indexOf("case 'desktop_accessibility_action'"));
  assert.ok(/stateId: args\.state_id/.test(stateCase) && /\bsessionId,/.test(stateCase), 'state handler forwards explicit state_id and session');
  const actionCase = handler.slice(handler.indexOf("case 'desktop_accessibility_action'"), handler.indexOf("case 'desktop_window_click'"));
  assert.ok(/match_mode:/.test(actionCase), 'find_and_act receives match_mode');
  assert.equal((actionCase.match(/signal: deps\.abortSignal\?\.signal,\s*sessionId,/g) || []).length, 2, 'both semantic paths carry the session');
  assert.ok(actionCase.includes('enforceFinalActionGate'), 'approval gate still present');
});

await test('sequence target guard reads the resolved control, not the selector', async () => {
  const text = (index: number, parentIndex: number, name: string) => node(index, { parentIndex, role: 'Text', name, automationId: '', patterns: [] });
  const nodes = [
    node(0, { role: 'Window', name: 'Shop', patterns: [] }),
    node(1, { name: 'Place order', automationId: 'btn7' }),
    node(2, { name: '', automationId: 'btn8' }), text(3, 2, 'Place order'), text(4, 2, 'Total'),
    node(5, { name: 'Place order', automationId: 'btn9', patterns: [] }), text(6, 5, 'Today'),
    node(7, { role: 'Document', name: 'Notes', patterns: [] }), text(8, 7, 'Place order'),
    node(9, { name: 'Next' }),
    node(10, { name: '', automationId: 'btn10', patterns: [] }), text(11, 10, 'Place order'), text(12, 10, 'Tomorrow'),
  ];
  const level = (target: DesktopAccessibilityNode) => classifyFinalActionTarget({ surface: 'desktop', toolName: 'desktop_window_click', intent: desktopAccessibilityTargetIntent(nodes, target) }).level;
  const pick = (input: any) => {
    const selected = selectDesktopAccessibilityTarget(nodes, { action: 'invoke', ...input });
    assert.ok(selected.ok);
    return level(selected.target);
  };
  assert.equal(pick({ automation_id: 'btn7' }), 'protected', 'opaque automation id');
  assert.equal(pick({ name: 'otal', match_mode: 'contains' }), 'protected', 'neutral child promoted to an unnamed order button');
  assert.equal(pick({ name: 'Today' }), 'protected', 'click fallback inside an order button');
  assert.equal(pick({ name: 'Tomorrow' }), 'protected', 'sibling label inside an unnamed button');
  assert.equal(pick({ name: 'Next' }), 'ordinary');
  assert.equal(level(nodes[7]), 'ordinary', 'document text does not make its editor a final action');

  seed('uia_state_guard', { generation: getDesktopWindowGeneration(W).accessibility }).nodes.splice(0, 250, ...nodes);
  const refused = await desktopAccessibilityAction({ state_id: 'uia_state_guard', element_id: 'uia_test_2', action: 'invoke', sessionId: 'sess-a',
    guardTarget: (intent) => (/place order/i.test(intent) ? 'needs approval' : undefined) });
  assert.equal(refused, 'ERROR: needs approval');
  assert.ok(desktopAccessibilitySnapshots.has('uia_state_guard'), 'nothing was invoked');
});

if (process.platform === 'win32') {
  await test('a fresh screenshot cannot vouch for a window that failed its live identity check', async () => {
    registerDesktopPacket('sess-a', { screenshotId: 'ds_stale', capturedAt: Date.now(), width: 400, height: 300, targetWindow: { ...W, isActive: true }, activeWindow: { ...W, isActive: true }, windowGeneration: getDesktopWindowGeneration(W).visual } as any);
    // NaN coordinates: even a regression here could never reach the mouse.
    const out = await desktopWindowClick({ window_token: tokenW }, { x: NaN, y: NaN, screenshot_id: 'ds_stale' }, { dispatch: 'foreground' }, 'sess-a');
    assert.ok(isError(out, 'STALE_WINDOW'), out);
  });

  await test('desktopGetAccessibilityState with an unresolvable state_id fails closed (no recapture)', async () => {
    seed('uia_state_live_fake', { generation: getDesktopWindowGeneration(W).accessibility });
    const out = await desktopGetAccessibilityState({}, 7, 500, undefined, { stateId: 'uia_state_live_fake', cursor: 100, sessionId: 'sess-a' });
    assert.ok(isError(out, 'STALE_WINDOW'), out);
    assert.equal(desktopAccessibilitySnapshots.size, 0, 'no new snapshot was captured');
    const foreign = await desktopGetAccessibilityState({}, 7, 500, undefined, { stateId: 'uia_state_nope', sessionId: 'sess-a' });
    assert.ok(isError(foreign, 'STATE_STALE'), foreign);
  });
}

if (process.platform === 'win32' && process.env.PROM_UIA_LIVE === '1') {
  await test('LIVE WinForms: stable paging, same-session find_and_act via FindFirst, cross-session refusal', async () => {
    const title = `PromUiaPaging-${process.pid}-${Date.now()}`;
    const marker = path.join(os.tmpdir(), `${title}.clicked`);
    const valueMarker = path.join(os.tmpdir(), `${title}.value`);
    const script = `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form
$f.Text = '${title}'; $f.Width = 900; $f.Height = 700
$p = New-Object System.Windows.Forms.FlowLayoutPanel; $p.Dock = 'Fill'; $p.AutoScroll = $true; $f.Controls.Add($p)
for ($i = 0; $i -lt 140; $i++) { $b = New-Object System.Windows.Forms.Button; $b.Text = "Row $i"; $b.Name = "row$i"; $p.Controls.Add($b) }
$go = New-Object System.Windows.Forms.Button; $go.Text = 'Prom Unique Go'; $go.Name = 'promGo'
$go.Add_Click({ Set-Content -Path '${marker.replace(/'/g, "''")}' -Value 'clicked' }); $p.Controls.Add($go)
$tb = New-Object System.Windows.Forms.TextBox; $tb.Name = 'promField'; $tb.AccessibleName = 'Prom Unique Field'; $tb.Width = 200
$tb.Add_TextChanged({ Set-Content -Path '${valueMarker.replace(/'/g, "''")}' -Value $tb.Text }); $p.Controls.Add($tb)
$t = New-Object System.Windows.Forms.Timer; $t.Interval = 45000; $t.Add_Tick({ $f.Close() }); $t.Start()
[void]$f.ShowDialog()`;
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { stdio: 'ignore', windowsHide: false });
    try {
      let first: any = null;
      let lastOut = '';
      for (let i = 0; i < 40 && !first?.ok; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const out = await desktopGetAccessibilityState({ title }, 7, 500, undefined, { limit: 60, sessionId: 'live-a' });
        lastOut = out;
        if (!out.startsWith('ERROR')) first = JSON.parse(out);
      }
      assert.ok(first?.ok && first.node_count > 120, `captured ${first?.node_count}: ${lastOut.slice(0, 400)}`);
      assert.equal(first.snapshot_reused, false);
      const ids: string[] = first.nodes.map((n: any) => n.element_id);
      let next = first.next_page;
      const t0 = Date.now();
      let pages = 0;
      while (next) {
        const page = JSON.parse(await desktopGetAccessibilityState({}, 7, 500, undefined, { stateId: next.state_id, cursor: next.cursor, limit: 60, sessionId: 'live-a' }));
        assert.equal(page.state_id, first.state_id);
        assert.equal(page.node_count, first.node_count);
        ids.push(...page.nodes.map((n: any) => n.element_id));
        next = page.next_page;
        pages++;
      }
      const pagingMs = Date.now() - t0;
      assert.equal(new Set(ids).size, first.node_count, 'stable ids, no duplicates across pages');
      console.log(`  live: capture ${first.capture_ms} ms for ${first.node_count} nodes; ${pages} reused pages in ${pagingMs} ms total`);
      const foreign = await desktopGetAccessibilityState({}, 7, 500, undefined, { stateId: first.state_id, cursor: 60, sessionId: 'live-b' });
      assert.ok(isError(foreign, 'STATE_STALE'), foreign);
      const ambiguous = await desktopAccessibilityFindAndAct({ selector: { title }, name: 'row 1', match_mode: 'contains', action: 'invoke', sessionId: 'live-a' });
      assert.ok(isError(ambiguous, 'INVALID_ARGUMENT'), 'contains "row 1" matches Row 1, Row 10.. => ambiguity, nothing clicked');
      assert.equal(fs.existsSync(marker), false);
      // focus needs no pattern, so it always reaches the UIA action script and
      // exercises the provider-side RuntimeId re-find. Classic WinForms controls
      // surface through the MSAA proxy and may refuse SetFocus while in the
      // background; the lookup result is reported either way.
      const t1 = Date.now();
      const focusedRaw = await desktopAccessibilityFindAndAct({ selector: { title }, name: 'prom unique go', action: 'focus', sessionId: 'live-a' });
      const focused = focusedRaw.startsWith('ERROR') ? JSON.parse(focusedRaw.slice(focusedRaw.indexOf('\n') + 1)) : JSON.parse(focusedRaw);
      const lookup = focused.ok ? focused.lookup : focused.details?.lookup;
      console.log(`  live: find_and_act(focus) ${Date.now() - t1} ms, ok=${focused.ok}, lookup=${lookup}${focused.ok ? '' : ` (${focused.code}: ${focused.message})`}`);
      assert.ok(focused.ok || focused.code === 'ACTION_UNSUPPORTED', focusedRaw.slice(0, 400));
      assert.equal(lookup, 'find_first', 'semantic re-find uses provider-side FindFirst');
      if (focused.ok) {
        const afterAction = await desktopGetAccessibilityState({}, 7, 500, undefined, { stateId: first.state_id, sessionId: 'live-a' });
        assert.ok(isError(afterAction, 'STATE_STALE'), 'the semantic action invalidated older snapshots of that window');
      }
      assert.equal(fs.existsSync(marker), false, 'focus must not click');
      // Classic WinForms buttons surface as MSAA Pane without Invoke: find_and_act
      // keeps the grounded center-click fallback on the matched bounds.
      const t2 = Date.now();
      const invoked = await desktopAccessibilityFindAndAct({ selector: { title }, name: 'prom unique go', action: 'invoke', sessionId: 'live-a' });
      console.log(`  live: find_and_act(invoke) ${Date.now() - t2} ms -> ${invoked.split('\n')[0].slice(0, 120)}`);
      assert.ok(!invoked.startsWith('ERROR'), invoked);
      for (let i = 0; i < 30 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(fs.existsSync(marker), 'the button click actually ran');
    } finally {
      try { child.kill(); } catch { }
      try { fs.unlinkSync(marker); } catch { }
      try { fs.unlinkSync(valueMarker); } catch { }
    }
  });
}

console.log(`accessibility-snapshot regression: ${passed} passed`);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
