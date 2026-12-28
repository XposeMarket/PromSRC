/**
 * End-to-end skill tool lifecycle through the PUBLIC surface only:
 * core skill_list / skill_read plus the skill_ops wrapper, dispatched exactly as
 * the runtime does (normalizeSkillOpsWrapperTool -> executeRegisteredCapabilityTool).
 * Runs in a disposable temp workspace + data dir; never touches the live catalog.
 *
 * Covers: create_bundle, list/read, inspect, resources CRUD, update_metadata,
 * manifest_write, export_bundle + import_bundle preservation, update_from_source,
 * audit_all / repair_metadata (preview + guarded apply), error paths, model-facing
 * hints naming only public tools, public schema args (triggerPolicy/promptSignals),
 * and audit freshness/refresh behaviour (watcher skip, periodic full scan,
 * full scan before repair apply). SKILL_OPS_PERF=1 prints warm audit timings.
 *
 * Run: npx tsx src/gateway/skills-runtime/skill-ops-lifecycle.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-ops-lifecycle-'));
const ws = path.join(tmpRoot, 'workspace');
const skillsDir = path.join(ws, 'skills');
fs.mkdirSync(skillsDir, { recursive: true });
process.env.PROMETHEUS_DATA_DIR = path.join(tmpRoot, 'data');
process.env.PROMETHEUS_WORKSPACE_DIR = ws;
// Some runtime modules resolve audit/ and memory/ relative to cwd at init time:
// enter the disposable root BEFORE any dynamic import so nothing lands in the checkout.
const originalCwd = process.cwd();
process.chdir(tmpRoot);

const RAW_HINT_RE = /skill_resource_read\(|skill_repair_metadata\(|skill_create\(|Use skill_create\b/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function seedSimpleSkill(id: string, description: string, triggers: string[]): void {
  const dir = path.join(skillsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), [
    '---',
    `name: "${id}"`,
    `description: "${description}"`,
    `triggers: ${JSON.stringify(triggers)}`,
    '---',
    '',
    `# ${id}`,
    '',
    'Ordinary fixture instructions.',
    '',
  ].join('\n'));
}

let failures = 0;
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok  ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${(error as Error).stack || (error as Error).message}`);
  }
}

async function main(): Promise<void> {
  seedSimpleSkill('weekly-garden-planner', 'Use when the user plans weekly garden watering and planting chores.', ['garden watering plan', 'planting schedule', 'weekly garden chores']);
  seedSimpleSkill('recipe-scaler', 'Use when the user wants to scale recipe ingredient quantities for more servings.', ['scale this recipe', 'recipe servings', 'ingredient quantities']);

  const { SkillsManager } = await import('./skills-manager.js');
  const { normalizeSkillOpsWrapperTool } = await import('../agents-runtime/wrapper-normalizers.js');
  const { executeRegisteredCapabilityTool } = await import('../agents-runtime/capabilities/registry.js');
  const { getSessionStorageDirectory } = await import('../session.js');
  const { getCisSystemTools } = await import('../tools/defs/cis-system.js');

  const sessionDir = path.resolve(getSessionStorageDirectory());
  assert.ok(sessionDir.startsWith(path.resolve(tmpRoot)), `session storage must be isolated, got ${sessionDir}`);

  const connectors = path.join(tmpRoot, 'connectors');
  const manager = new SkillsManager(ws, connectors);
  let fullScans = 0;
  const realScan = manager.scanSkills.bind(manager);
  manager.scanSkills = ((sig?: string) => { fullScans += 1; return realScan(sig); }) as typeof manager.scanSkills;
  const deps: any = { skillsManager: manager };

  async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; error: boolean }> {
    const wrapped = normalizeSkillOpsWrapperTool(name, args);
    if (wrapped?.error) return { text: wrapped.error, error: true };
    const dispatch: any = await executeRegisteredCapabilityTool({
      name: wrapped ? wrapped.name : name,
      args: wrapped ? wrapped.args : args,
      workspacePath: ws,
      deps,
      sessionId: 'skill-ops-lifecycle-regression',
    } as any);
    assert.equal(dispatch.handled, true, `${name} must be handled by the capability registry`);
    const text = String(dispatch.result.result ?? '');
    assert.doesNotMatch(text, RAW_HINT_RE, `${name}/${String(args.action || '')} output must not name non-public skill tools`);
    return { text, error: dispatch.result.error === true };
  }
  const ops = (action: string, args: Record<string, unknown> = {}) => call('skill_ops', { action, ...args });
  const inspect = async (id: string) => {
    const r = await ops('inspect', { id });
    assert.equal(r.error, false, r.text);
    return JSON.parse(r.text);
  };

  const ID = 'demo-lifecycle';
  const COPY = 'demo-lifecycle-copy';

  await check('public skill_ops schema exposes executor-supported routing args', () => {
    const def: any = getCisSystemTools().find((t: any) => t.function?.name === 'skill_ops')?.function;
    const props = def.parameters.properties;
    for (const key of ['triggerPolicy', 'promptSignals', 'implicitInvocation', 'triggerPositivePrompts', 'triggerNegativePrompts']) {
      assert.ok(props[key], `skill_ops schema missing ${key}`);
    }
    assert.ok(props.repairs.items.properties.triggerPolicy, 'repairs[] missing triggerPolicy');
    assert.ok(props.repairs.items.properties.promptSignals, 'repairs[] missing promptSignals');
  });

  await check('create_bundle via skill_ops (with evaluated triggers + resource)', async () => {
    const r = await ops('create_bundle', {
      id: ID,
      name: 'Demo Lifecycle',
      description: 'Use when the user asks to run the demo lifecycle checklist for fixture bundles.',
      instructions: '# Demo Lifecycle\n\nFollow the checklist in references/guide.md.',
      triggers: 'demo lifecycle checklist, run demo lifecycle, lifecycle checklist fixture',
      triggerPositivePrompts: ['Run the demo lifecycle checklist please'],
      triggerNegativePrompts: ['Scale this recipe for eight servings'],
      categories: 'testing,fixtures',
      requiredTools: 'workspace_write',
      resources: [{ path: 'references/guide.md', content: '# Guide\n\nalpha-step', description: 'Checklist guide' }],
    });
    assert.equal(r.error, false, r.text);
    assert.match(r.text, /Resources: 1/);
  });

  await check('create_bundle duplicate without overwrite is rejected', async () => {
    const r = await ops('create_bundle', { id: ID, name: 'Dup', instructions: 'x' });
    assert.equal(r.error, true);
    assert.match(r.text, /already exists/);
  });

  await check('create_bundle missing fields / trigger without evaluations are rejected', async () => {
    assert.match((await ops('create_bundle', { name: 'x', instructions: 'y' })).text, /id is required/);
    const noEval = await ops('create_bundle', { id: 'no-eval', name: 'No Eval', instructions: 'z', triggers: 'some unique trigger phrase' });
    assert.equal(noEval.error, true);
    assert.match(noEval.text, /positive and negative/);
    assert.equal(fs.existsSync(path.join(skillsDir, 'no-eval')), false, 'rejected create must not write files');
  });

  await check('create (simple skill) keeps categories and requiredTools', async () => {
    const r = await ops('create', {
      id: 'simple-fixture',
      name: 'Simple Fixture',
      description: 'Use when the simple fixture skill is requested by name in tests.',
      instructions: 'Simple fixture instructions.',
      categories: 'testing,simple',
      requiredTools: 'workspace_write',
    });
    assert.equal(r.error, false, r.text);
    const info = await inspect('simple-fixture');
    assert.deepEqual(info.categories, ['testing', 'simple']);
    assert.deepEqual(info.requiredTools, ['workspace_write']);
  });

  await check('skill_list finds the new bundle; skill_read shows public resource hint', async () => {
    const list = await call('skill_list', { query: 'demo lifecycle checklist' });
    assert.equal(list.error, false);
    assert.equal(JSON.parse(list.text).skills[0].id, ID);
    const read = await call('skill_read', { id: ID });
    assert.equal(read.error, false);
    assert.match(read.text, /Bundled resources \(1; load only when relevant\)/);
    assert.ok(read.text.includes(`skill_ops({"action":"resource_read","id":"${ID}","path":"<resource path>"})`), read.text);
  });

  await check('inspect preserves authored metadata', async () => {
    const info = await inspect(ID);
    assert.deepEqual(info.categories, ['testing', 'fixtures']);
    assert.deepEqual(info.requiredTools, ['workspace_write']);
    assert.equal(info.triggers.length, 3);
    assert.deepEqual(info.resources.map((r: any) => r.path), ['references/guide.md']);
  });

  await check('resources CRUD via skill_ops', async () => {
    const listed = await ops('resource_list', { id: ID });
    assert.match(listed.text, /references\/guide\.md/);
    assert.ok(listed.text.includes(`skill_ops({"action":"resource_read","id":"${ID}"`), 'resource_list must print the public read hint');
    assert.match((await ops('resource_read', { id: ID, path: 'references/guide.md' })).text, /alpha-step/);
    const write = await ops('resource_write', { id: ID, path: 'templates/report.md', content: 'beta-template', description: 'Report template' });
    assert.equal(write.error, false, write.text);
    assert.match(write.text, /Resources now: 2/);
    assert.match((await ops('resource_read', { id: ID, path: 'templates/report.md' })).text, /beta-template/);
    const truncated = await ops('resource_read', { id: ID, path: 'templates/report.md', max_chars: 4 });
    assert.match(truncated.text, /\(truncated\)/);
    const escape = await ops('resource_write', { id: ID, path: '../escape.md', content: 'nope' });
    assert.equal(escape.error, true);
    assert.equal(fs.existsSync(path.join(skillsDir, 'escape.md')), false);
    const del = await ops('resource_delete', { id: ID, path: 'templates/report.md' });
    assert.equal(del.error, false, del.text);
    assert.match(del.text, /Resources now: 1/);
    assert.equal((await ops('resource_read', { id: ID, path: 'templates/report.md' })).error, true);
    assert.equal((await ops('resource_read', { id: ID })).error, true, 'missing path');
    assert.equal((await ops('resource_list', { id: 'no-such-skill' })).error, true);
  });

  await check('update_metadata + manifest_write persist and gate trigger changes', async () => {
    // manifest_write is a raw overlay write; update_metadata patches must layer on top of it.
    const mw = await ops('manifest_write', { id: ID, manifest: { categories: ['testing', 'fixtures', 'e2e'] } });
    assert.equal(mw.error, false, mw.text);
    assert.deepEqual((await inspect(ID)).categories, ['testing', 'fixtures', 'e2e']);
    assert.equal((await ops('manifest_write', { id: ID, manifest: 'not json' })).error, true);
    const upd = await ops('update_metadata', { id: ID, description: 'Use when the user asks to run the demo lifecycle checklist on fixture bundles end to end.' });
    assert.equal(upd.error, false, upd.text);
    assert.match((await inspect(ID)).description, /end to end/);
    assert.equal((await ops('update_metadata', { id: ID })).error, true, 'no-op update must error');
    const gated = await ops('update_metadata', { id: ID, addTriggers: 'another demo lifecycle phrase' });
    assert.equal(gated.error, true, 'trigger change without evaluations must be rejected');
    const badPolicy = await ops('update_metadata', { id: ID, triggerPolicy: { version: 99 } });
    assert.equal(badPolicy.error, true, 'invalid triggerPolicy must be rejected as a tool error, not a thrown exception');
    assert.match(badPolicy.text, /triggerPolicy/);
    const badRepair = await ops('repair_metadata', { mode: 'apply', confirm: true, repairs: [{ id: ID, triggerPolicy: { version: 99 } }] });
    assert.equal(badRepair.error, true);
    assert.match(badRepair.text, /preflight/);
    const explicit = await ops('update_metadata', { id: ID, triggerPolicy: { version: 2, mode: 'explicit' } });
    assert.equal(explicit.error, false, explicit.text);
    const afterPatches = await inspect(ID);
    assert.deepEqual(afterPatches.triggerPolicy, { version: 2, mode: 'explicit' });
    assert.match(afterPatches.description, /end to end/, 'a later update_metadata must not revert an earlier overlay edit');
    assert.deepEqual(afterPatches.categories, ['testing', 'fixtures', 'e2e'], 'update_metadata must keep manifest_write fields');
    const repaired = await ops('repair_metadata', { mode: 'apply', confirm: true, repairs: [{ id: ID, lifecycle: 'active', name: 'Demo Lifecycle Bundle' }] });
    assert.equal(repaired.error, false, repaired.text);
    const afterRepair = await inspect(ID);
    assert.equal(afterRepair.name, 'Demo Lifecycle Bundle');
    assert.match(afterRepair.description, /end to end/, 'repair apply must not revert earlier overlay edits');
    assert.deepEqual(afterRepair.triggerPolicy, { version: 2, mode: 'explicit' });
  });

  await check('export_bundle + import_bundle preserve instructions, metadata and resources', async () => {
    const zip = path.join(tmpRoot, 'exports', `${ID}.zip`);
    const exp = await ops('export_bundle', { id: ID, outputPath: zip });
    assert.equal(exp.error, false, exp.text);
    assert.ok(fs.statSync(zip).size > 0);
    const relative = await ops('export_bundle', { id: ID, outputPath: 'relative-out/demo.zip' });
    assert.equal(relative.error, false, relative.text);
    assert.ok(fs.existsSync(path.join(ws, 'relative-out', 'demo.zip')), 'a relative path lands in the workspace');
    const imp = await ops('import_bundle', { source: zip, id: COPY });
    assert.equal(imp.error, false, imp.text);
    const src = await inspect(ID);
    const copy = await inspect(COPY);
    assert.equal(copy.description, src.description);
    // Import may append its own provenance category (e.g. "imported"); every authored one must survive.
    for (const category of src.categories) assert.ok(copy.categories.includes(category), `category ${category} lost on reimport`);
    assert.deepEqual(copy.requiredTools, src.requiredTools);
    assert.deepEqual(copy.triggers, src.triggers);
    assert.deepEqual(copy.triggerPolicy, { version: 2, mode: 'explicit' }, 'overlay-only triggerPolicy must survive export');
    assert.deepEqual(copy.resources.map((r: any) => r.path).sort(), src.resources.map((r: any) => r.path).sort());
    assert.match((await ops('resource_read', { id: COPY, path: 'references/guide.md' })).text, /alpha-step/);
    assert.match((await call('skill_read', { id: COPY })).text, /Follow the checklist/);
    const again = await ops('import_bundle', { source: zip, id: COPY });
    assert.equal(again.error, true, 'reimport over an existing id without overwrite must fail');
    const over = await ops('import_bundle', { source: zip, id: COPY, overwrite: true });
    assert.equal(over.error, false, over.text);
  });

  await check('update_from_source refreshes from stored provenance', async () => {
    const originalBefore = await inspect(ID);
    const r = await ops('update_from_source', { id: COPY });
    assert.equal(r.error, false, r.text);
    assert.match(r.text, new RegExp(`- ${COPY} `), 'an id-override import must refresh itself');
    assert.doesNotMatch(r.text, new RegExp(`- ${ID} `), 'must not refresh/overwrite the upstream-named skill');
    assert.equal((await inspect(ID)).provenance?.source, originalBefore.provenance?.source, 'original skill provenance untouched');
    assert.equal((await ops('update_from_source', { id: 'weekly-garden-planner' })).error, true, 'no provenance source');
  });

  await check('legacy provenance refresh selects only an unambiguous root', async () => {
    const file = manager.get(COPY)!.provenancePath!;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const zip = new (await import('jszip')).default();
    zip.file('SKILL.md', fs.readFileSync(path.join(skillsDir, 'weekly-garden-planner', 'SKILL.md')));
    const archive = path.join(tmpRoot, 'legacy.zip');
    fs.writeFileSync(archive, await zip.generateAsync({ type: 'nodebuffer' }));
    for (const upstreamFolder of [undefined, '.import-legacy']) {
      fs.writeFileSync(file, JSON.stringify({ ...saved, source: archive, upstreamFolder }));
      manager.scanSkills();
      const refreshed = await ops('update_from_source', { id: COPY });
      assert.equal(refreshed.error, false, refreshed.text);
      assert.equal((await inspect(COPY)).provenance.upstreamFolder, '.');
    }
    const source = path.join(tmpRoot, 'legacy-collection');
    for (const dir of ['one', 'two']) fs.cpSync(path.join(skillsDir, ID), path.join(source, dir), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...saved, source, upstreamFolder: undefined }));
    manager.scanSkills();
    const refused = await ops('update_from_source', { id: COPY });
    assert.equal(refused.error, true);
    assert.match(refused.text, /exactly one skill root, found 2/);
  });

  await check('null metadata lists preserve saved tools and categories', async () => {
    const updated = await ops('update_metadata', { id: ID, requiredTools: null, categories: null, name: 'Demo Updated' });
    assert.equal(updated.error, false, updated.text);
    const info = await inspect(ID);
    assert.deepEqual(info.requiredTools, ['workspace_write']);
    assert.deepEqual(info.categories, ['testing', 'fixtures', 'e2e']);
  });

  await check('explicit empty triggers mask later native manifest changes without routing evaluations', async () => {
    const id = 'simple-fixture';
    assert.deepEqual((await inspect(id)).triggers, []);
    const updated = await ops('update_metadata', { id, triggers: [] });
    assert.equal(updated.error, false, updated.text);
    const file = path.join(skillsDir, id, 'skill.json');
    const native = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...native, triggers: ['native fixture request'] }));
    manager.scanSkills();
    assert.deepEqual((await inspect(id)).triggers, []);
  });

  await check('corrupt overlay blocks metadata updates and the entire repair batch', async () => {
    const file = manager.get(ID)!.overlayPath!;
    const saved = fs.readFileSync(file);
    const broken = Buffer.from('{"triggerPolicy":');
    try {
      fs.writeFileSync(file, broken);
      const update = await ops('update_metadata', { id: ID, description: 'should not persist' });
      assert.equal(update.error, true);
      assert.match(update.text, /Cannot read skill manifest/);
      assert.deepEqual(fs.readFileSync(file), broken);
      const other = manager.get(COPY)!.overlayPath!;
      const before = fs.readFileSync(other);
      const repair = await ops('repair_metadata', { mode: 'apply', confirm: true, repairs: [COPY, ID].map(id => ({ id, description: 'should not persist' })) });
      assert.equal(repair.error, true);
      assert.equal(JSON.parse(repair.text).preflight, true);
      assert.deepEqual(fs.readFileSync(other), before);
      assert.deepEqual(fs.readFileSync(file), broken);
    } finally { fs.writeFileSync(file, saved); }
  });

  await check('unreadable overlay blocks export even after catalog reload', async () => {
    const file = manager.get(ID)!.overlayPath!;
    fs.renameSync(file, file + '.bak');
    try {
      fs.mkdirSync(file);
      manager.scanSkills();
      const outputPath = path.join(tmpRoot, 'broken.zip');
      const result = await ops('export_bundle', { id: ID, outputPath });
      assert.equal(result.error, true);
      assert.match(result.text, /Cannot read skill manifest/);
      assert.equal(fs.existsSync(outputPath), false);
    } finally { fs.rmdirSync(file); fs.renameSync(file + '.bak', file); manager.scanSkills(); }
  });

  await check('explicit empty metadata lists survive a full reload', async () => {
    const before = await inspect(ID);
    assert.ok(before.categories.length && before.requiredTools.length);
    const ungated = await ops('update_metadata', { id: ID, categories: '', removeTriggers: before.triggers });
    assert.equal(ungated.error, true, 'removing the final trigger must not bypass evaluation');
    assert.deepEqual((await inspect(ID)).triggers, before.triggers);
    const clear = await ops('update_metadata', { id: ID, categories: '', requiredTools: [] });
    assert.equal(clear.error, false, clear.text);
    manager.scanSkills();
    const after = await inspect(ID);
    assert.deepEqual(after.categories, []);
    assert.deepEqual(after.requiredTools, []);
  });

  await check('source refresh rejects missing and ambiguous upstream folders without installing anything', async () => {
    const source = path.join(tmpRoot, 'collection');
    const upstream = path.join(source, 'garden');
    fs.mkdirSync(source);
    fs.cpSync(path.join(skillsDir, 'weekly-garden-planner'), upstream, { recursive: true });
    const id = 'garden-copy';
    const imported = await ops('import_bundle', { source, id });
    assert.equal(imported.error, false, imported.text);
    const snapshot = () => fs.readdirSync(skillsDir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => {
      const p = path.join(e.parentPath, e.name); return [p, fs.readFileSync(p).toString('base64')];
    }).sort();
    const before = snapshot();
    fs.renameSync(upstream, path.join(source, 'other'));
    for (const problem of ['missing', 'ambiguous']) {
      if (problem === 'ambiguous') for (const group of ['one', 'two']) fs.cpSync(path.join(source, 'other'), path.join(source, group, 'garden'), { recursive: true });
      const result = await ops('update_from_source', { id });
      assert.equal(result.error, true, result.text);
      assert.match(result.text, new RegExp(`garden.*${problem}`));
      assert.deepEqual(snapshot(), before);
    }
    fs.rmSync(path.join(source, 'two'), { recursive: true });
    fs.appendFileSync(path.join(source, 'one', 'garden', 'SKILL.md'), '\nRefreshed garden instructions.');
    const refreshed = await ops('update_from_source', { id });
    assert.equal(refreshed.error, false, refreshed.text);
    assert.match(fs.readFileSync(path.join(skillsDir, id, 'SKILL.md'), 'utf8'), /Refreshed garden instructions/);
    assert.equal(fs.existsSync(path.join(skillsDir, 'other')), false);
    assert.equal(fs.existsSync(path.join(skillsDir, 'garden')), false);
  });

  await check('next audit sees connector skill creation and edits', async () => {
    const audit = async () => JSON.parse((await ops('audit_all', { scope: 'connector-fixture', onlyProblems: false })).text);
    assert.equal((await audit()).totalScanned, 0);
    const root = path.join(connectors, 'fixture', 'skill');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'SKILL.md');
    fs.writeFileSync(file, '---\ndescription: first description\n---\nOriginal');
    assert.equal((await audit()).totalScanned, 1);
    fs.appendFileSync(file, ' changed');
    await audit();
    assert.match(manager.get('connector-fixture')!.instructions, /Original changed/);
  });

  await check('import/export error paths', async () => {
    assert.equal((await ops('import_bundle', {})).error, true);
    assert.equal((await ops('import_bundle', { source: path.join(tmpRoot, 'missing.zip') })).error, true);
    assert.equal((await ops('export_bundle', { id: 'no-such-skill' })).error, true);
  });

  await check('audit_all + repair_metadata preview/apply guard use public hints', async () => {
    const audit = await ops('audit_all', { scope: 'demo', onlyProblems: false });
    assert.equal(audit.error, false, audit.text);
    assert.ok(JSON.parse(audit.text).totalScanned >= 2);
    const preview = await ops('repair_metadata', { mode: 'preview', ids: 'weekly-garden-planner,recipe-scaler', threshold: 101 });
    assert.equal(preview.error, false);
    assert.ok(preview.text.includes('skill_ops({"action":"repair_metadata","mode":"apply","confirm":true,"repairs":[...]})'), preview.text);
    const noConfirm = await ops('repair_metadata', { mode: 'apply', repairs: [{ id: ID, description: 'x' }] });
    assert.equal(noConfirm.error, true);
    assert.match(noConfirm.text, /skill_ops\(\{"action":"repair_metadata","mode":"preview"\}\)/);
    const empty = await ops('repair_metadata', { mode: 'apply', confirm: true });
    assert.equal(empty.error, true);
    const applied = await ops('repair_metadata', { mode: 'apply', confirm: true, repairs: [{ id: 'recipe-scaler', description: 'Use when the user wants to scale recipe ingredient quantities up or down for a different number of servings.' }] });
    assert.equal(applied.error, false, applied.text);
    assert.equal(JSON.parse(applied.text).applied, 1);
  });

  await check('wrapper/argument errors', async () => {
    assert.match((await ops('frobnicate')).text, /Unsupported skill_ops action/);
    assert.equal((await call('skill_ops', {})).error, true);
    assert.equal((await ops('inspect', {})).error, true);
    assert.equal((await ops('inspect', { id: 'no-such-skill' })).error, true);
    assert.equal((await call('skill_read', { id: 'no-such-skill' })).error, true);
  });

  await check('audit refresh without fs.watch (unsupported/disabled) always full-scans', async () => {
    const prev = process.env.PROMETHEUS_DISABLE_SKILL_WATCH;
    process.env.PROMETHEUS_DISABLE_SKILL_WATCH = '1';
    try {
      const noWatch = new SkillsManager(ws);
      let scans = 0;
      const real = noWatch.scanSkills.bind(noWatch);
      noWatch.scanSkills = ((sig?: string) => { scans += 1; return real(sig); }) as typeof noWatch.scanSkills;
      assert.equal(noWatch.refreshSkillsForAudit(), true);
      assert.equal(noWatch.refreshSkillsForAudit(), true, 'without a watcher every audit must reload fully');
      assert.equal(scans, 2);
    } finally {
      if (prev === undefined) delete process.env.PROMETHEUS_DISABLE_SKILL_WATCH; else process.env.PROMETHEUS_DISABLE_SKILL_WATCH = prev;
    }
  });

  const watcherActive = (manager as any).treeWatcherActive === true;
  if (!watcherActive) console.log('  skip watcher-dependent refresh checks: recursive fs.watch unavailable on this platform');
  if (watcherActive) await check('audit refresh: unchanged catalog skips reload, any out-of-band change reloads', async () => {
    await sleep(400); // let watcher events from the writes above settle
    await ops('audit_all', {}); // absorbs pending changes
    const before = fullScans;
    await ops('audit_all', {});
    await ops('repair_metadata', { mode: 'preview' });
    assert.equal(fullScans, before, 'repeated audits on an unchanged catalog must not reload');

    // Periodic FULL scan safety net (covers a dropped watcher event).
    (manager as any).lastScanAt = Date.now() - 61_000;
    await ops('audit_all', {});
    assert.equal(fullScans, before + 1, 'stale last full scan must force a full reload');
    await ops('audit_all', {});
    assert.equal(fullScans, before + 1);

    // Repair APPLY always reloads first (stale-write prevention), even on a clean tree.
    await ops('repair_metadata', { mode: 'apply', confirm: true, repairs: [{ id: 'no-such-skill', description: 'x' }] });
    assert.equal(fullScans, before + 2, 'repair apply must full-scan before preflight');
    await sleep(400);
    await ops('audit_all', {});
    const settled = fullScans;

    // Resource-only change: not covered by the cheap tree signature, must still reload for audits.
    fs.writeFileSync(path.join(skillsDir, ID, 'references', 'extra.md'), 'gamma');
    await sleep(400);
    await ops('audit_all', {});
    assert.equal(fullScans, settled + 1, 'resource-only change must trigger a full reload for audits');

    // New skill folder created out of band: audit and plain reads see it.
    seedSimpleSkill('oob-fixture-skill', 'Use when the out of band fixture skill is requested by name.', ['out of band fixture', 'oob fixture skill', 'fixture skill oob']);
    await sleep(400);
    const audit = JSON.parse((await ops('audit_all', { scope: 'oob-fixture', onlyProblems: false })).text);
    assert.equal(audit.totalScanned, 1, 'out-of-band skill must be audited');
    fs.rmSync(path.join(skillsDir, 'oob-fixture-skill'), { recursive: true, force: true });
    seedSimpleSkill('oob-read-skill', 'Use when the out of band read fixture is requested by name.', ['oob read fixture', 'read fixture oob', 'out of band read']);
    await sleep(400);
    assert.equal((await call('skill_read', { id: 'oob-read-skill' })).error, false, 'skill_read must see an out-of-band skill');
  });

  if (process.env.SKILL_OPS_PERF === '1') {
    const time = async (label: string, fn: () => Promise<unknown>) => {
      const t = performance.now(); await fn(); console.log(`  perf ${label}: ${(performance.now() - t).toFixed(1)}ms`);
    };
    await sleep(400);
    await time('audit_all (warm, unchanged)', () => ops('audit_all', {}));
    await time('repair preview (warm, unchanged)', () => ops('repair_metadata', { mode: 'preview' }));
  }

  try { (manager as any).treeWatcher?.close?.(); } catch {}
  process.chdir(originalCwd);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* sqlite handles may still be open; temp dir only */ }
  if (failures) {
    console.error(`skill-ops-lifecycle regression: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log('skill-ops-lifecycle regression: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  try { process.chdir(originalCwd); fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
