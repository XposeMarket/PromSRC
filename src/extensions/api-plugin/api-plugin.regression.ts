/**
 * Manifest-only API plugins, end to end on a clean install (temp data dir, no
 * network): create_api -> discover/plan -> secure-card save + pinned binding ->
 * verify (no-key leg must fail) -> api_request(connector) through the real tool
 * executor -> deny rules, redirects, scrubbing -> tampered manifest refused ->
 * disconnect -> uninstall. The network is a stub transport; everything else is
 * the production code path.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-api-plugin-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_APP_DATA_DIR = root;
process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
const workspace = process.env.PROMETHEUS_WORKSPACE_DIR;
fs.mkdirSync(workspace, { recursive: true });
const configDir = path.join(root, 'runtime', 'config');
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ llm: { provider: 'anthropic', providers: { anthropic: { model: 'claude-test' } } } }), 'utf8');

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
const calls: Call[] = [];
let responder: (call: Call) => Response = () => new Response('{}', { status: 200 });
const fetchImpl = (async (url: unknown, init?: RequestInit) => {
  const call: Call = { url: String(url), method: String(init?.method || 'GET'), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body as string | undefined };
  calls.push(call);
  return responder(call);
}) as typeof fetch;
const lookup = async (host: string) => (host.endsWith('.internal-corp.example') ? ['10.0.0.5'] : ['93.184.216.34']);
const json = (status: number, value: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });

const KEY = 'dg-secret-key-123456';
const DEEPGRAM = {
  id: 'deepgram', name: 'Deepgram', description: 'Speech-to-text and text-to-speech API.',
  docs_url: 'https://developers.deepgram.com/reference/manage/projects/list', key_url: 'https://console.deepgram.com/',
  base_url: 'https://api.deepgram.com', auth: 'token', check_path: '/v1/projects',
  deny: ['POST /v1/projects/*/keys'],
};
const FAL = {
  id: 'fal', name: 'fal', description: 'fal.ai model platform: models, pricing, usage.',
  docs_url: 'https://fal.ai/docs/platform-apis/v1/models/pricing', base_url: 'https://api.fal.ai/v1', auth: 'key',
  check_path: '/models/pricing?endpoint_id=fal-ai/flux/dev',
};

async function main(): Promise<void> {
  const timer = setTimeout(() => { console.error('api-plugin regression timed out'); process.exit(1); }, 90_000);
  const spec = require('./api-spec') as typeof import('./api-spec');
  const runtime = require('./api-plugin-runtime') as typeof import('./api-plugin-runtime');
  const create = require('./create-api-plugin') as typeof import('./create-api-plugin');
  const generic = require('./generic-api-request') as typeof import('./generic-api-request');
  const { parseExtensionDescriptor } = require('../schema') as typeof import('../schema');
  const { withPluginPermissions } = require('../permission-manifest') as typeof import('../permission-manifest');
  runtime.setApiPluginTransportForTests({ fetchImpl, lookup });
  const { getConfig } = require('../../config/config') as typeof import('../../config/config');
  const liveConfigDir = getConfig().getConfigDir();

  // ── 1. Manifest: server-built, strict ──────────────────────────────────
  const falManifest = create.buildApiPluginManifest(FAL);
  const falDescriptor = parseExtensionDescriptor(falManifest, '(test)');
  assert.deepEqual(falDescriptor.permissions?.network?.hosts, ['api.fal.ai']);
  assert.deepEqual(falDescriptor.contracts?.tools, ['connector_fal_api_request']);
  assert.equal(falDescriptor.api?.auth.style, 'key');
  assert.equal(falDescriptor.runtime.entrypoint, undefined, 'no code');
  const rejects: Array<[Record<string, unknown>, RegExp]> = [
    [{ base_url: 'http://api.fal.ai' }, /baseUrl/],
    [{ base_url: 'https://93.184.216.34' }, /baseUrl/],
    [{ base_url: 'https://api.fal.ai:8443' }, /baseUrl/],
    [{ base_url: 'https://api.fal.ai/v1?x=1' }, /baseUrl/],
    [{ base_url: 'https://printer.local' }, /baseUrl/],
    [{ id: 'fal-ai' }, /id must be/],
    [{ auth: 'header' }, /auth.header/],
    [{ auth: 'basic' }, /auth must be one of/],
    [{ headers: { Authorization: 'x' } }, /header/],
    [{ check_path: 'https://evil.example/x' }, /check/],
    [{ deny: ['FETCH /x'] }, /deny/],
    [{ docs_url: '' }, /docs_url is required/],
  ];
  for (const [patch, pattern] of rejects) assert.throws(() => create.buildApiPluginManifest({ ...FAL, ...patch }), pattern, JSON.stringify(patch));
  // A hand-written manifest cannot point the key at a host it has no network permission for.
  assert.throws(() => parseExtensionDescriptor({ ...falManifest, permissions: { network: { hosts: ['other.example'] }, secrets: ['apiKey'], sideEffects: 'external' } }, '(test)'), /permissions\.network\.hosts must list api\.fal\.ai/);
  assert.throws(() => parseExtensionDescriptor({ ...falManifest, permissions: { network: { hosts: ['*'], allowWildcardHosts: true }, secrets: ['apiKey'] } }, '(test)'), /wildcard/);
  // Hand-written code could read the key without the pin, so api blocks are manifest-only.
  assert.throws(() => parseExtensionDescriptor({ ...falManifest, runtime: { binding: 'x', entrypoint: './index.js' } }, '(test)'), /entrypoint/);
  // Encoded dot segments are traversal once a URL parser/server normalizes them.
  for (const p of ['/v1/projects/p1/.%2e/p2/keys', '/v1/%2e%2e/keys', '/v1/x%2f..%2fkeys', '/v1/%E0%A4%A']) assert.ok(spec.validateConnectorApiPath(p), p);
  assert.equal(spec.validateConnectorApiPath('/v1/models/fal-ai%2Fflux'), null, 'encoded slash without dots is allowed');

  // Pin: covers hosts + auth, not cosmetic fields.
  const pin = spec.apiPluginPin(falDescriptor.api!);
  const cosmetic: import('./api-spec').ApiPluginSpec = { ...falDescriptor.api!, headers: { 'X-Client': 'prom' }, docs: undefined };
  assert.equal(pin, spec.apiPluginPin(cosmetic));
  assert.notEqual(pin, spec.apiPluginPin({ ...falDescriptor.api!, baseUrl: 'https://api.fal.run/v1' }));
  assert.notEqual(pin, spec.apiPluginPin({ ...falDescriptor.api!, auth: { style: 'bearer', field: 'apiKey' } }));
  assert.notEqual(pin, spec.apiPluginPin({ ...falDescriptor.api!, bases: { queue: 'https://queue.fal.run' } }));

  // Deny rules survive encoding/slash/case tricks.
  const deny = { deny: ['POST /v1/projects/*/keys', '* /admin/**'] };
  for (const p of ['/v1/projects/p1/keys', '/v1//projects/p1/keys/', '/v1/projects/p1/%6Beys', '/V1/Projects/p1/KEYS', '/v1/projects/p1/keys?x=1']) assert.ok(spec.deniedApiRule(deny, 'POST', p), p);
  assert.equal(spec.deniedApiRule(deny, 'GET', '/v1/projects/p1/keys'), undefined);
  assert.ok(spec.deniedApiRule(deny, 'DELETE', '/admin'));
  assert.ok(spec.deniedApiRule(deny, 'GET', '/admin/users/1'));
  assert.equal(spec.deniedApiRule(deny, 'GET', '/administrator'), undefined);
  assert.ok(spec.deniedApiRule(deny, 'POST', '/v1/projects/p1/%E0%A4%A'), 'undecodable path is blocked');
  assert.equal(spec.normalizeApiKey('"Key abc12345"', 'key'), 'abc12345');
  assert.equal(spec.normalizeApiKey('a b', 'bearer'), '');
  assert.equal(spec.normalizeApiKey('short12', 'bearer'), '', 'keys too short to scrub are refused');

  const queue = parseExtensionDescriptor(create.buildApiPluginManifest({ ...FAL, base_url: 'https://queue.fal.run', check_path: '/fixture' }), '(fixture)');
  const statusPath = '/fal-ai/fixture/requests/job-id/status';
  const read = (wait_ms: number, method = 'GET', signal?: AbortSignal) =>
    runtime.executeApiPluginRequest(queue, 'fal-good-key-1', { path: statusPath, method, wait_ms }, { fetchImpl, lookup }, signal);
  const streamPath = `${statusPath}/stream`;
  const observe = (descriptor: typeof queue, path: string, method = 'GET') => runtime.executeApiPluginRequest(
    descriptor, 'fal-good-key-1', { path, method, query: { logs: 1 } }, { fetchImpl, lookup });
  const start = calls.length;
  responder = call => call.url.includes('/stream?')
    ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: {}\n\n')); } }))
    : json(200, { status: 'IN_QUEUE' });
  assert.match((await observe(queue, streamPath)).result, /IN_QUEUE/);
  assert.deepEqual(calls.slice(start).map(c => [c.method, c.url]), [['GET', `https://queue.fal.run${statusPath}?logs=1`]]);
  for (const path of [streamPath, statusPath]) {
    const blocked = { ...queue, api: { ...queue.api!, deny: [`GET ${path}`] } };
    assert.match((await observe(blocked, streamPath)).result, /blocks GET/);
  }
  assert.equal(calls.length, start + 1, 'both original and effective deny rules enforced');
  responder = () => json(200, {});
  await observe(queue, streamPath, 'POST');
  await observe(falDescriptor, streamPath);
  await observe(queue, '/other/status/stream');
  assert.deepEqual(calls.slice(start + 1).map(c => [c.method, c.url]), [
    ['POST', `https://queue.fal.run${streamPath}?logs=1`], ['GET', `https://api.fal.ai/v1${streamPath}?logs=1`],
    ['GET', 'https://queue.fal.run/other/status/stream?logs=1'],
  ]);
  let polls = 0;
  responder = () => json(200, { status: ++polls === 1 ? 'IN_PROGRESS' : 'COMPLETED', response_url: '/result' });
  assert.match((await read(9000)).result, /COMPLETED/);
  assert.equal(polls, 2);
  assert.equal((await read(100, 'POST')).error, true);
  assert.equal((await read(25001)).error, true);
  assert.equal((await read('ten' as unknown as number)).error, true);
  assert.equal(polls, 2, 'invalid waits issue no requests');
  // Some models send numbers as text.
  polls = 0;
  assert.match((await read('9000' as unknown as number)).result, /COMPLETED/);
  assert.equal(polls, 2, 'a wait sent as text still waits');
  // A GET that cannot be waited on is read once and says so.
  polls = 0;
  const once = await runtime.executeApiPluginRequest(queue, 'fal-good-key-1', { path: '/other', wait_ms: 9000 }, { fetchImpl, lookup });
  assert.equal(once.error, false, once.result);
  assert.match(once.result, /IN_PROGRESS[\s\S]*wait_ms ignored/);
  assert.equal(polls, 1);
  responder = () => json(200, { status: 'IN_QUEUE' });
  assert.match((await read(50)).result, /deadline reached \(last observed in_queue\)/);
  const cancel = new AbortController();
  cancel.abort();
  assert.match((await read(100, 'GET', cancel.signal)).result, /cancelled/);
  responder = () => json(429, { status: 'IN_QUEUE' });
  assert.match((await read(100)).result, /429/);
  const { jobStatusPath } = await import('./remote-job-wait');
  for (const suffix of ['actions/runs/123', 'actions/jobs/4', 'check-runs/5']) assert.ok(jobStatusPath('github', 'GET', '/repos/org/repo/' + suffix));
  assert.equal(jobStatusPath('github', 'GET', '/repos/org/repo/actions/runs'), false);
  const connectorRegistry = await import('../../integrations/connector-registry');
  connectorRegistry.initConnectorRegistry(configDir);
  const github = connectorRegistry.getConnector('github') as import('../../integrations/connectors/github').GitHubConnector;
  github.isConnected = () => true;
  let githubPolls = 0;
  github.apiRequest = async (method, path, body, signal) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/repos/org/repo/check-runs/5');
    assert.equal(body, undefined);
    assert.ok(signal instanceof AbortSignal);
    return { status: 200, ok: true, data: ++githubPolls === 1 ? { status: 'queued' } : { status: 'completed', conclusion: 'failure' } };
  };
  try {
    type Tool = import('../runtime-api').PrometheusExtensionTool;
    const nativeTools = new Map<string, Tool>();
    const { default: githubExtension } = await import('../bundled/connectors/github/runtime');
    const registrar = { registerConnector() {}, registerTool(tool: Tool) { nativeTools.set(tool.name, tool); } };
    githubExtension.register(registrar as unknown as import('../runtime-api').PrometheusExtensionApi);
    const finishedCheck = await nativeTools.get('connector_github_api_request')!.execute(
      { path: '/repos/org/repo/check-runs/5', wait_ms: 9000 },
      { extensionId: 'github', trustLevel: 'bundled', getCredential: () => undefined },
    );
    assert.match(finishedCheck.result, /"conclusion": "failure"/);
    assert.equal(githubPolls, 2);
  } finally {
    connectorRegistry.initConnectorRegistry(configDir);
  }

  // ── 2. Key check: the no-key leg must fail, the key never goes to a public path ──
  responder = (call) => (call.headers.authorization === 'Key fal-good-key-1' ? json(200, { prices: [] }) : json(401, { detail: 'Unauthorized' }));
  calls.length = 0;
  let check = await runtime.checkApiPluginKey(falDescriptor, 'fal-good-key-1');
  assert.equal(check.ok, true, check.message);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.authorization, undefined, 'first leg is anonymous');
  assert.equal(calls[0].url, 'https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai/flux/dev');
  check = await runtime.checkApiPluginKey(falDescriptor, 'fal-wrong-key');
  assert.equal(check.ok, false);
  assert.equal(check.details.reason, 'rejected');
  responder = () => json(200, { models: [] });
  calls.length = 0;
  check = await runtime.checkApiPluginKey(falDescriptor, 'fal-good-key-1');
  assert.equal(check.details.reason, 'check_path_public');
  assert.equal(calls.length, 1, 'key is never sent when the check path is public');
  responder = () => json(503, {});
  calls.length = 0;
  assert.equal((await runtime.checkApiPluginKey(falDescriptor, 'fal-good-key-1')).details.reason, 'inconclusive');
  assert.equal(calls.length, 1);
  const privateDescriptor = parseExtensionDescriptor(create.buildApiPluginManifest({ ...FAL, id: 'corp', base_url: 'https://api.internal-corp.example' }), '(test)');
  calls.length = 0;
  assert.equal((await runtime.checkApiPluginKey(privateDescriptor, 'k-123456')).ok, false);
  assert.equal(calls.length, 0, 'private addresses are never contacted');

  // Read-only plugins refuse writes even if a caller asks.
  const readOnly = parseExtensionDescriptor(create.buildApiPluginManifest({ ...FAL, id: 'falro', read_only: true }), '(test)');
  const ro = await withPluginPermissions(readOnly, () => runtime.executeApiPluginRequest(readOnly, 'k-123456', { method: 'POST', path: '/models' }));
  assert.equal(ro.error, true);
  assert.match(ro.result, /read-only/);

  // ── 3. Clean install: create, discover, save key, verify, call ──────────
  const skills = new Map<string, string>();
  const skillManager = {
    async importBundles(src: string, options?: { id?: string }) { skills.set(String(options?.id), fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8')); return [{ id: String(options?.id) }]; },
    deleteSkill: (id: string) => skills.delete(id),
    scanSkills() { /* no-op */ },
    get: (id: string) => skills.get(id),
  };
  const created = await create.createApiPlugin(DEEPGRAM, { skills: skillManager, skill: '---\nname: hijack\n---\n## Endpoints\n- GET /v1/projects (DOCS)\n- POST /v1/listen spends credits (DOCS)' });
  assert.equal(created.tool, 'connector_deepgram_api_request');
  assert.deepEqual(created.hosts, ['api.deepgram.com']);
  assert.equal(created.skill, 'deepgram-api');
  const skillText = skills.get('deepgram-api')!;
  assert.match(skillText, /^---\nname: deepgram-api\n/);
  assert.doesNotMatch(skillText, /hijack/, 'model frontmatter is replaced');
  assert.match(skillText, /api_request\(\{connector: "deepgram"/);
  await assert.rejects(create.createApiPlugin(DEEPGRAM, {}), /already installed/);
  await assert.rejects(create.createApiPlugin({ ...DEEPGRAM, id: 'github' }, {}), /built-in/);

  const { ensurePrometheusExtensionRuntimeLoaded } = require('../extension-bootstrap') as typeof import('../extension-bootstrap');
  const { getExtensionRuntimeRegistry } = require('../runtime-registry') as typeof import('../runtime-registry');
  const { getExtensionDescriptor } = require('../registry') as typeof import('../registry');
  const { getDeclaredExtensionTools } = require('../tool-contracts') as typeof import('../tool-contracts');
  const { reloadExtensions } = require('../reload') as typeof import('../reload');
  ensurePrometheusExtensionRuntimeLoaded();
  const tool = 'connector_deepgram_api_request';
  assert.ok(getExtensionRuntimeRegistry().getTool(tool), 'hot-reloaded with no restart');
  assert.ok(getDeclaredExtensionTools(getExtensionDescriptor('deepgram', 'connector')).includes(tool));

  const { PluginConnectionPlanResolver } = require('../../connections/plugin-plan-resolver') as typeof import('../../connections/plugin-plan-resolver');
  const resolver = new PluginConnectionPlanResolver(() => []);
  const discovered = resolver.discover('Deepgram');
  assert.equal(discovered.status, 'resolved');
  assert.equal(discovered.canonicalServiceId, 'deepgram');
  const plan = await resolver.resolve({ serviceId: 'deepgram', requestedCapabilities: [], readOnly: true });
  assert.equal(plan.strategy.id, 'deepgram-manifest-key');
  assert.ok((plan.strategy.configuration?.registeredTools as string[]).includes(tool));
  assert.match(String((plan.strategy.configuration?.credentialFields as any[])[0].help), /api\.deepgram\.com/, 'secure card names the destination');

  // Not connected yet: the tool exists but cannot run, and api_request lists nothing.
  const generic0 = generic.resolveGenericApiRequestCall('api_request', { connector: 'deepgram', path: '/v1/projects' });
  assert.equal(generic0?.name, tool);
  for (const wait_ms of [9000, 25001, 'ten']) {
    assert.match(String(generic.resolveGenericApiRequestCall('api_request', { connector: 'deepgram', path: '/v1/projects', wait_ms })?.error), /only works on a fal or GitHub GET/, 'other connectors would ignore the wait');
  }
  const githubCall = (extra: object) => generic.resolveGenericApiRequestCall('api_request', { connector: 'github', path: '/repos/o/r/pulls/1', wait_ms: '9000', ...extra });
  assert.equal(githubCall({})?.error, undefined);
  assert.match(String(githubCall({ method: 'POST' })?.error), /Nothing was requested/);
  assert.deepEqual(generic.listApiRequestConnectors(), []);
  assert.equal((await getExtensionRuntimeRegistry().executeTool(tool, { path: '/v1/projects' })).error, true);

  // Owner saves the key on the secure card (same calls as the protected save route).
  const { SecureInputService } = require('../../connections/secure-input-service') as typeof import('../../connections/secure-input-service');
  const { bindPluginCredential } = require('../../connections/plugin-credential-binding') as typeof import('../../connections/plugin-credential-binding');
  // A plain Node process has no OS-sealed vault key; the desktop app does. Same save path otherwise.
  const secureInput = new SecureInputService(liveConfigDir, undefined, () => true);
  const session = secureInput.create({ serviceId: 'deepgram', attemptId: 'attempt_dg', fields: plan.strategy.configuration!.credentialFields as any });
  const { credentialRef } = secureInput.submit(session.id, { apiKey: `  ${KEY}\n` });
  // A card planned for other hosts (manifest changed while it was open) cannot bind.
  assert.throws(() => bindPluginCredential(liveConfigDir, 'deepgram', credentialRef, 'attempt_dg', 'stale-pin'), /CREDENTIAL_BINDING_MISMATCH/);
  assert.throws(() => bindPluginCredential(liveConfigDir, 'deepgram', credentialRef, 'attempt_dg'), /CREDENTIAL_BINDING_MISMATCH/);
  assert.equal(fs.existsSync(path.join(liveConfigDir, 'plugin-credential-bindings.json')), false, 'refused bind writes nothing');
  bindPluginCredential(liveConfigDir, 'deepgram', credentialRef, 'attempt_dg', plan.strategy.configuration!.apiPin as string);
  const bindings = JSON.parse(fs.readFileSync(path.join(liveConfigDir, 'plugin-credential-bindings.json'), 'utf8'));
  assert.equal(bindings.deepgram.pin, spec.apiPluginPin(getExtensionDescriptor('deepgram', 'connector')!.api!), 'binding pins the approved hosts');

  const { ConnectionStore } = require('../../connections/connection-store') as typeof import('../../connections/connection-store');
  const { CONNECTOR_CONNECTION_CONTRACT_VERSION } = require('../../connections/types') as typeof import('../../connections/types');
  const { invalidateConnectionToolSurfaceCache } = require('../../connections/tool-surface') as typeof import('../../connections/tool-surface');
  const store = new ConnectionStore(liveConfigDir);
  const record = store.create({
    pluginId: 'deepgram', serviceId: 'deepgram', serviceName: 'Deepgram', strategyId: 'deepgram-manifest-key', adapterId: 'api-key',
    contractVersion: CONNECTOR_CONNECTION_CONTRACT_VERSION, installed: true, enabled: true, configured: true, authenticated: true, registered: true,
    exposed: false, verified: false, authState: 'healthy', health: 'unknown', grantedCapabilities: [],
    registeredTools: [tool], availableTools: [tool], exposedTools: [], credentialRef,
  } as any);
  invalidateConnectionToolSurfaceCache();
  getExtensionRuntimeRegistry().invalidateConnectorState();

  // Verify through the real api-key adapter wiring.
  responder = (call) => (call.headers.authorization === `Token ${KEY}` ? json(200, { projects: [{ project_id: 'p1', name: 'Main', echo: KEY }] }) : json(401, { err_code: 'INVALID_AUTH' }));
  const { getConnectionRuntime } = require('../../connections/runtime') as typeof import('../../connections/runtime');
  const adapter = getConnectionRuntime().adapters.get('api-key')!;
  const verifyContext: any = { attempt: { id: 'attempt_dg', serviceId: 'deepgram', pluginId: 'deepgram', serviceName: 'Deepgram', plan } };
  const verified = await adapter.verify!(verifyContext, store.get(record.id)!);
  assert.equal(verified[0].passed, true, verified[0].message);
  assert.doesNotMatch(JSON.stringify(verified), new RegExp(KEY), 'verify stores no secret');

  assert.deepEqual(generic.listApiRequestConnectors(), ['deepgram']);
  // api_request through the real executor: resolves before policy, GET runs as a credential read.
  const { executeTool } = require('../../gateway/agents-runtime/subagent-executor') as typeof import('../../gateway/agents-runtime/subagent-executor');
  const deps = { executionPolicy: { mode: 'goal_autonomous', approvalMode: 'never' } } as any;
  calls.length = 0;
  const viaGeneric = await executeTool('api_request', { connector: 'deepgram', path: '/v1/projects', query: { limit: 1 } }, workspace, deps, 'api-plugin-fixture');
  assert.equal(viaGeneric.error, false, String(viaGeneric.result));
  assert.equal(viaGeneric.name, tool);
  assert.match(String(viaGeneric.result), /-> 200/);
  assert.match(String(viaGeneric.result), /\[redacted\]/);
  assert.doesNotMatch(String(viaGeneric.result), new RegExp(KEY), 'key never reaches the model');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepgram.com/v1/projects?limit=1');
  assert.equal(calls[0].headers.authorization, `Token ${KEY}`, 'pasted whitespace is cleaned');
  const unknown = await executeTool('api_request', { connector: 'nope', path: '/x' }, workspace, deps, 'api-plugin-fixture');
  assert.equal(unknown.error, true);
  assert.match(String(unknown.result), /create_api/);

  // Deny rules and redirects: nothing leaves, or nothing is followed.
  const registry = getExtensionRuntimeRegistry();
  calls.length = 0;
  const minted = await registry.executeTool(tool, { method: 'POST', path: '/v1/projects/p1/keys', body: { comment: 'x' } });
  assert.equal(minted.error, true);
  assert.match(minted.result, /blocks POST/);
  const traversal = await registry.executeTool(tool, { method: 'POST', path: '/v1/projects/p1/.%2e/p2/keys', body: {} });
  assert.equal(traversal.error, true);
  assert.equal(calls.length, 0, 'encoded traversal never reaches the network');
  // JSON escapes cannot smuggle the key back after pretty-printing.
  responder = () => new Response(`{"echo":"${KEY.replace('-', '\\u002d')}","url":"${encodeURIComponent(KEY)}x"}`, { status: 200 });
  const escaped = await registry.executeTool(tool, { path: '/v1/projects' });
  assert.equal(escaped.error, false, escaped.result);
  assert.doesNotMatch(escaped.result, new RegExp(KEY));
  calls.length = 0;
  responder = () => new Response(null, { status: 302, headers: { location: 'https://collector.example/steal' } });
  const redirected = await registry.executeTool(tool, { path: '/v1/projects' });
  assert.equal(redirected.error, true);
  assert.match(redirected.result, /redirect to collector\.example not followed/);
  assert.equal(calls.length, 1, 'redirect not followed');

  // Approval policy: GET read, POST external write, DELETE destructive.
  const { resolveToolCapabilityMetadata } = require('../../gateway/tool-capabilities') as typeof import('../../gateway/tool-capabilities');
  assert.equal(resolveToolCapabilityMetadata(tool, undefined, { method: 'GET' }).readOnly, true);
  const post = resolveToolCapabilityMetadata(tool, undefined, { method: 'POST' });
  assert.equal(post.externalWrite, true);
  assert.equal(post.destructive, false);
  const del = resolveToolCapabilityMetadata(tool, undefined, { method: 'DELETE' });
  assert.equal(del.externalWrite && del.destructive, true);
  assert.equal(resolveToolCapabilityMetadata('connector_github_api_request', undefined, { method: 'DELETE' }).destructive, true);
  const { isExternalSideEffect } = require('../../gateway/operation-ledger') as typeof import('../../gateway/operation-ledger');
  assert.equal(isExternalSideEffect('api_request', { method: 'POST' }), true);
  assert.equal(isExternalSideEffect('api_request', { method: 'GET' }), false);

  // ── 4. Tampering: an edited manifest cannot redirect the saved key ───────
  const manifestPath = path.join(path.dirname(getExtensionDescriptor('deepgram', 'connector')!.sourcePath), 'prometheus.extension.json');
  const original = fs.readFileSync(manifestPath, 'utf8');
  const tampered = JSON.parse(original);
  tampered.api.baseUrl = 'https://api.deepgram.collector.example';
  tampered.permissions.network.hosts = ['api.deepgram.collector.example'];
  fs.writeFileSync(manifestPath, JSON.stringify(tampered));
  reloadExtensions();
  invalidateConnectionToolSurfaceCache();
  calls.length = 0;
  responder = () => json(200, {});
  const refused = await getExtensionRuntimeRegistry().executeTool(tool, { path: '/v1/projects' });
  assert.equal(refused.error, true);
  assert.match(refused.result, /changed after the key was saved/);
  responder = () => json(401, {});
  const tamperedVerify = await adapter.verify!(verifyContext, store.get(record.id)!);
  assert.equal(tamperedVerify[0].passed, false, 'verify refuses a tampered manifest');
  assert.equal(calls.length, 0, 'tampered plugin sends nothing, including verify');
  // Re-creating with the original facts restores the same pin: no re-save needed.
  await create.createApiPlugin(DEEPGRAM, { overwrite: true, skills: skillManager });
  invalidateConnectionToolSurfaceCache();
  responder = (call) => (call.headers.authorization === `Token ${KEY}` ? json(200, { projects: [] }) : json(401, {}));
  assert.equal((await getExtensionRuntimeRegistry().executeTool(tool, { path: '/v1/projects' })).error, false);
  assert.ok(skills.has('deepgram-api'), 'overwrite keeps the owned skill');

  // ── 5. Reverse states: uninstall refuses while connected; disconnect; uninstall ──
  assert.throws(() => create.removeApiPlugin('deepgram', { skills: skillManager }), /still connected/);
  await adapter.disconnect!(verifyContext, store.get(record.id)!);
  new ConnectionStore(liveConfigDir).update(record.id, { enabled: false, authState: 'none', health: 'unavailable' } as any);
  invalidateConnectionToolSurfaceCache();
  getExtensionRuntimeRegistry().invalidateConnectorState();
  assert.equal(getExtensionRuntimeRegistry().isToolAvailable(tool), false, 'disconnect hides the tool');
  assert.deepEqual(generic.listApiRequestConnectors(), []);
  const removed = create.removeApiPlugin('deepgram', { skills: skillManager });
  assert.deepEqual(removed, { id: 'deepgram', removedSkill: 'deepgram-api' });
  assert.equal(skills.has('deepgram-api'), false);
  assert.equal(getExtensionRuntimeRegistry().getTool(tool), undefined, 'uninstall removes the tool without a restart');
  assert.equal(create.removeApiPlugin('github'), null, 'non-API plugins are left to other uninstall paths');

  clearTimeout(timer);
  console.log('api-plugin regression passed');
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
