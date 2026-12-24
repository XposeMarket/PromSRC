/**
 * Regression: vendor-retired models must not be offered or sent.
 * - Anthropic retired Sonnet 4.5 (2026-11-30): its aliases resolve to Sonnet 5.5.
 * - Anthropic removed fast mode from Opus 4.8 (2026-11-30): speed falls back to standard.
 * - xAI ended grok-build-0.1 (2026-11-19): saved pins resolve to grok-4.7.
 * Codex gpt-5.x retirement is covered by codex-account-fallback.regression.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeProviderModel, inferProviderForBareModel, RETIRED_MODEL_SUCCESSORS, resolveConfiguredAgentRouting } from '../agents/model-routing';
import { captureTurnRouteSnapshot } from '../gateway/chat/turn-route-snapshot';
import { normalizeSpeed, supportsFastSpeed } from './reasoning-capabilities';
import { ANTHROPIC_MODELS } from './anthropic-adapter';
import { readPageSource } from '../../scripts/lib/page-source.cjs';

let failures = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`not ok - ${name}\n  ${(err as Error).message}`);
  }
}

check('Sonnet 4.5 aliases and dated ids resolve to Sonnet 5.5', () => {
  for (const id of ['sonnet-4.5', 'sonnet-4-5', 'claude-sonnet-4.5', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250514', 'claude-sonnet-4-5-20250929', 'Claude-Sonnet-4-5-20250929']) {
    assert.equal(normalizeProviderModel('anthropic', id), 'claude-sonnet-5-5', id);
  }
  assert.equal(inferProviderForBareModel('sonnet-4.5'), 'anthropic');
});

check('grok-build-0.1 resolves to grok-4.7 on xai only', () => {
  assert.equal(normalizeProviderModel('xai', 'grok-build-0.1'), 'grok-4.7');
  assert.equal(normalizeProviderModel('xai', 'grok-4.6'), 'grok-4.6');
});

check('live models are untouched', () => {
  assert.equal(normalizeProviderModel('anthropic', 'claude-sonnet-4-6'), 'claude-sonnet-4-6');
  assert.equal(normalizeProviderModel('anthropic', 'opus-5.5'), 'claude-opus-5-5');
  assert.equal(normalizeProviderModel('anthropic', 'claude-opus-4-8'), 'claude-opus-4-8');
});

check('Opus 4.8 fast is downgraded to standard', () => {
  assert.equal(supportsFastSpeed('anthropic', 'claude-opus-4-8'), false);
  // Live 400 on 2026-12-22: claude-opus-5-6 does not support `speed`.
  assert.equal(supportsFastSpeed('anthropic', 'claude-opus-5-6'), false);
  assert.equal(normalizeSpeed('anthropic', 'claude-opus-5-6', 'fast'), 'standard');
  assert.equal(supportsFastSpeed('anthropic', 'claude-opus-5-5'), true);
  assert.equal(supportsFastSpeed('anthropic', 'claude-opus-5'), true);
  assert.equal(normalizeSpeed('anthropic', 'claude-opus-4-8', 'fast'), 'standard');
  assert.equal(normalizeSpeed('anthropic', 'claude-opus-4-7', 'fast'), 'standard');
});

check('Opus 5 / 5.5 and Fable/Mythos 5.2 keep fast', () => {
  for (const m of ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-mythos-5-2']) {
    assert.equal(normalizeSpeed('anthropic', m, 'fast'), 'fast', m);
  }
});

check('every retired successor is itself a live, non-retired model', () => {
  for (const [provider, map] of Object.entries(RETIRED_MODEL_SUCCESSORS)) {
    for (const target of Object.values(map)) {
      assert.ok(!map[target], `${provider}: ${target} is itself retired`);
    }
  }
  for (const target of Object.values(RETIRED_MODEL_SUCCESSORS.anthropic)) {
    assert.ok(ANTHROPIC_MODELS.includes(target), `${target} missing from ANTHROPIC_MODELS`);
  }
});

check('no catalog or picker list offers a retired Anthropic/xAI id', () => {
  const root = path.resolve(__dirname, '..', '..');
  const files = [
    'src/providers/anthropic-adapter.ts',
    'src/extensions/bundled/providers/xai/prometheus.extension.json',
    'src/extensions/bundled/providers/anthropic/prometheus.extension.json',
    'web-ui/src/components/agent-model-picker.js',
    'web-ui/src/mobile/mobile-settings.js',
    'web-ui/src/mobile/mobile-model-badge.js',
    'web-ui/src/legacy-desktop-bootstrap.js',
    'web-ui/src/pages/SettingsPage.js',
    'web-ui/index.html',
  ];
  const retiredIds = ['claude-sonnet-4-5', 'grok-build-0.1'];
  for (const rel of files) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const text = readPageSource(file);
    for (const id of retiredIds) {
      assert.ok(!text.includes(`'${id}`) && !text.includes(`"${id}`), `${rel} still lists ${id}`);
    }
  }
});

check('fresh-install Codex defaults are not retired gpt-5.x ids', () => {
  const root = path.resolve(__dirname, '..', '..');
  const classic = fs.readFileSync(path.join(root, 'src/config/config-classic.ts'), 'utf8');
  assert.match(classic, /CODEX_MODEL \?\? 'gpt-6\.1-sol'/);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/extensions/bundled/providers/openai_codex/prometheus.extension.json'), 'utf8'));
  assert.ok(!/^gpt-5/.test(manifest.config.defaults.model), `manifest default ${manifest.config.defaults.model}`);
  const picker = fs.readFileSync(path.join(root, 'web-ui/src/onboarding/model-picker.js'), 'utf8');
  const codexModels = picker.match(/const CODEX_MODELS = \[([^\]]*)\]/);
  assert.ok(codexModels, 'onboarding CODEX_MODELS not found');
  assert.ok(!/gpt-5\.[45]/.test(codexModels[1]), `onboarding CODEX_MODELS still offers ${codexModels[1]}`);
});

check('main-chat turn route sends the successor for a retired saved model', () => {
  const fakeProvider = { chat: async () => { throw new Error('no network in regression'); } } as any;
  const cases: Array<[string, string, string]> = [
    ['anthropic', 'claude-sonnet-4-5-20250929', 'claude-sonnet-5-5'],
    ['xai', 'grok-build-0.1', 'grok-4.7'],
    ['anthropic', 'claude-opus-4-8', 'claude-opus-4-8'],
    ['openai_codex', 'sol', 'sol'],
  ];
  for (const [provider, saved, expected] of cases) {
    const config = { llm: { provider, providers: { [provider]: { model: saved } } } };
    const snapshot = captureTurnRouteSnapshot({ config }, { buildProvider: () => fakeProvider });
    assert.equal(snapshot.model, expected, `${provider}/${saved}`);
    const explicit = captureTurnRouteSnapshot({ config, providerId: provider, model: saved }, { buildProvider: () => fakeProvider });
    assert.equal(explicit.model, expected, `explicit ${provider}/${saved}`);
  }
});

check('per-route reasoning default applies to a remapped retired pin', () => {
  const cfg = {
    llm: { provider: 'anthropic', providers: { anthropic: { model: 'claude-opus-4-8' } } },
    agent_model_defaults: { main_chat: 'anthropic/claude-sonnet-4-5' },
    agent_model_default_reasoning: { main_chat: 'high' },
  };
  const routing = resolveConfiguredAgentRouting(cfg, { id: 'main' });
  assert.equal(routing.modelName, 'claude-sonnet-5-5');
  assert.equal(routing.reasoningEffort, 'high');
});

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('retired models: all checks passed');
