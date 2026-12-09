import assert from 'node:assert/strict';
import vercelExtension from './runtime.js';

const registeredTools = new Map<string, any>();
vercelExtension.register({
  registerConnector: () => undefined,
  registerTool: (tool: any) => registeredTools.set(tool.name, tool),
} as any);

const context = {
  extensionId: 'vercel',
  trustLevel: 'bundled',
  getCredential: (field: string) => field === 'apiKey' ? 'regression-test-token' : undefined,
} as any;

let lastUrl: URL | undefined;
let lastInit: RequestInit | undefined;
let fetchCount = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  fetchCount += 1;
  lastUrl = new URL(String(input));
  lastInit = init;
  const body = lastUrl.pathname === '/v13/deployments'
    ? { uid: 'test-deployment', readyState: 'QUEUED' }
    : lastUrl.pathname === '/v9/projects/linked-site'
      ? { id: 'prj_linked', name: 'linked-site', link: { type: 'github', org: 'XposeMarket', repo: 'xpose-site', repoId: 123456, productionBranch: 'main' } }
    : lastUrl.pathname.startsWith('/v9/projects/')
      ? { id: 'prj_unlinked', name: 'unlinked' }
    : lastUrl.pathname.endsWith('/events')
      ? [{ payload: { date: 'not-a-timestamp', text: 'build started' } }]
      : { teams: [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

async function run() {
  try {
    const createDeployment = registeredTools.get('connector_vercel_create_deployment');
    assert(createDeployment, 'create deployment tool must register');

    for (const [provider, identifier, value] of [
      ['gitlab', 'projectId', 'gitlab-project-17'],
      ['bitbucket', 'repoUuid', '{bb-repository-uuid}'],
    ]) {
      const result = await createDeployment.execute({
        name: 'regression-deployment',
        gitSource: { type: provider, [identifier]: value, ref: 'main' },
      }, context);
      assert.equal(result.error, false, `${provider} source deployment should be accepted`);
      const body = JSON.parse(String(lastInit?.body));
      assert.equal(body.gitSource[identifier], value, `${provider} source identifier must survive normalization`);
    }

    // 2026-10-02: a Git-linked project fills the repo + production branch.
    const linked = await createDeployment.execute({ name: 'linked-site', projectId: 'linked-site' }, context);
    assert.equal(linked.error, false, `linked project deployment should be accepted: ${linked.result}`);
    const linkedBody = JSON.parse(String(lastInit?.body));
    assert.equal(linkedBody.gitSource.repo, 'xpose-site');
    assert.equal(linkedBody.gitSource.org, 'XposeMarket');
    assert.equal(linkedBody.gitSource.ref, 'main');
    // Explicit ref wins over the production branch default.
    await createDeployment.execute({ name: 'linked-site', projectId: 'linked-site', gitRef: 'feature/x' }, context);
    assert.equal(JSON.parse(String(lastInit?.body)).gitSource.ref, 'feature/x');
    // An unlinked project with no repo still fails with an actionable message.
    const unlinked = await createDeployment.execute({ name: 'unlinked', projectId: 'unlinked', gitRef: 'main' }, context);
    assert.equal(unlinked.error, true);
    assert.match(unlinked.result, /Git-linked Vercel project/);

    const events = registeredTools.get('connector_vercel_deployment_events');
    assert(events, 'deployment events tool must register');
    const malformedTimestamp = await events.execute({ deployment: 'deployment-1', limit: -4 }, context);
    assert.equal(malformedTimestamp.error, false, 'a malformed event timestamp must not fail the events request');
    assert.match(malformedTimestamp.result, /build started/, 'event text should remain available without a valid timestamp');
    assert.equal(lastUrl?.searchParams.get('limit'), '1', 'negative event limits must clamp to one');

    const listTeams = registeredTools.get('connector_vercel_list_teams');
    await listTeams.execute({ limit: -20 }, context);
    assert.equal(lastUrl?.searchParams.get('limit'), '1', 'negative list limits must clamp to one');

    const apiRequest = registeredTools.get('connector_vercel_api_request');
    const beforeTraversal = fetchCount;
    const traversal = await apiRequest.execute({ path: '/v9/%2e%2e/projects' }, context);
    assert.equal(traversal.error, true, 'encoded parent-directory traversal must be rejected');
    assert.equal(fetchCount, beforeTraversal, 'rejected traversal must not reach fetch');

    const encodedSeparator = await apiRequest.execute({ path: '/v9/%2e%2e%2fprojects' }, context);
    assert.equal(encodedSeparator.error, true, 'encoded path separators must be rejected');
    assert.equal(fetchCount, beforeTraversal, 'encoded-separator traversal must not reach fetch');

    const doubleEncodedTraversal = await apiRequest.execute({ path: '/v9/%252e%252e/projects' }, context);
    assert.equal(doubleEncodedTraversal.error, true, 'double-encoded parent-directory traversal must be rejected');
    assert.equal(fetchCount, beforeTraversal, 'double-encoded traversal must not reach fetch');

    const deeplyEncodedTraversal = await apiRequest.execute({ path: '/v9/%252525252e%252525252e/projects' }, context);
    assert.equal(deeplyEncodedTraversal.error, true, 'parent-directory traversal beyond the decode depth must be rejected');
    assert.equal(fetchCount, beforeTraversal, 'deeply encoded traversal must not reach fetch');

    const rawQuery = await apiRequest.execute({ path: '/v9/projects?limit=1000000' }, context);
    assert.equal(rawQuery.error, true, 'raw query text must not bypass query validation');
    assert.equal(fetchCount, beforeTraversal, 'raw query text must not reach fetch');

    const invalidStructuredQuery = await apiRequest.execute({ path: '/v9/projects', query: { limit: 'x'.repeat(1025) } }, context);
    assert.equal(invalidStructuredQuery.error, true, 'structured query values must retain their length bound');
    assert.equal(fetchCount, beforeTraversal, 'invalid structured query must not reach fetch');

    const validRequest = await apiRequest.execute({ path: '/v9/projects', query: { limit: 10 } }, context);
    assert.equal(validRequest.error, false, 'valid versioned API paths should remain usable');
    assert.equal(lastUrl?.pathname, '/v9/projects');
    assert.equal(lastUrl?.searchParams.get('limit'), '10', 'validated structured query must be preserved');

    const encodedProjectId = await apiRequest.execute({ path: '/v9/projects/project%20name' }, context);
    assert.equal(encodedProjectId.error, false, 'ordinary encoded project identifiers should remain usable');
    assert.equal(lastUrl?.pathname, '/v9/projects/project%20name');

    // 2026-12-09: Vercel rejects productionBranch on POST /v11/projects and
    // PATCH /v9/projects, and gitRepository on PATCH (400 "should NOT have
    // additional property"). They go to /branch and /link instead.
    const calls: Array<{ method: string; path: string; body: any }> = [];
    const recordingFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ method: String(init?.method || 'GET'), path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const payload = url.pathname.endsWith('/link') ? {} : { id: 'prj_new', name: 'site' };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const createProject = registeredTools.get('connector_vercel_create_project');
      const created = await createProject.execute({ name: 'site', gitRepository: { type: 'github', repo: 'XposeMarket/site' }, productionBranch: 'main', framework: 'nextjs' }, context);
      assert.equal(created.error, false, `create_project should succeed: ${created.result}`);
      assert.equal(calls[0].path, '/v11/projects');
      assert.equal(calls[0].body.productionBranch, undefined, 'create body must not carry productionBranch');
      assert.equal(calls[0].body.gitRepository.repo, 'XposeMarket/site', 'create keeps gitRepository');
      assert.deepEqual(calls[1], { method: 'PATCH', path: '/v9/projects/prj_new/branch', body: { branch: 'main' } });
      assert.match(created.result, /Production branch: main/);

      calls.length = 0;
      const updateProject = registeredTools.get('connector_vercel_update_project');
      const updated = await updateProject.execute({ projectId: 'site', gitRepository: { type: 'github', org: 'XposeMarket', repo: 'site' }, productionBranch: 'release', rootDirectory: 'webplay' }, context);
      assert.equal(updated.error, false, `update_project should succeed: ${updated.result}`);
      assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /v9/projects/site/link', 'PATCH /v9/projects/site', 'PATCH /v9/projects/site/branch']);
      assert.deepEqual(calls[0].body, { type: 'github', repo: 'XposeMarket/site' });
      assert.deepEqual(calls[1].body, { rootDirectory: 'webplay' }, 'PATCH body must carry only accepted settings');
      assert.deepEqual(calls[2].body, { branch: 'release' });

      calls.length = 0;
      const branchOnly = await updateProject.execute({ projectId: 'site', settings: { productionBranch: 'main' } }, context);
      assert.equal(branchOnly.error, false, 'a production-branch-only update must be accepted');
      assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['PATCH /v9/projects/site/branch']);

      calls.length = 0;
      const badRepo = await updateProject.execute({ projectId: 'site', gitRepository: { type: 'github' } }, context);
      assert.equal(badRepo.error, true, 'gitRepository without a repo must fail before any request');
      assert.equal(calls.length, 0);

      // Create sends gitRepository as { type, repo: "owner/name" } only.
      calls.length = 0;
      const createdOrg = await createProject.execute({ name: 'site', gitRepository: { type: 'github', org: 'XposeMarket', repo: 'site' } }, context);
      assert.equal(createdOrg.error, false, `create_project should succeed: ${createdOrg.result}`);
      const createOrgBody: any = calls[0].body;
      assert.deepEqual(createOrgBody.gitRepository, { type: 'github', repo: 'XposeMarket/site' });

      calls.length = 0;
      const badCreate = await createProject.execute({ name: 'site', gitRepository: { type: 'github' } }, context);
      assert.equal(badCreate.error, true, 'create with gitRepository lacking a repo must fail before any request');
      assert.equal(calls.length, 0);

      // A /link response without an id must not be summarized as "undefined (undefined)".
      calls.length = 0;
      const linkOnly = await updateProject.execute({ projectId: 'site', gitRepository: { type: 'github', repo: 'XposeMarket/site' } }, context);
      assert.equal(linkOnly.error, false, `link-only update should succeed: ${linkOnly.result}`);
      assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /v9/projects/site/link']);
      assert.ok(!String(linkOnly.result).includes('undefined'), `link-only result must not contain undefined: ${linkOnly.result}`);
    } finally {
      globalThis.fetch = recordingFetch;
    }
    console.log('vercel connector regression: ok');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
