import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { planMessageExtensionActivation } from './activation-planner.js';

function connector(params: {
  id: string;
  name: string;
  tools: string[];
  capabilities?: string[];
  aliases?: string[];
}) {
  return {
    id: params.id,
    manifest: {
      id: params.id,
      kind: 'connector',
      name: params.name,
      tags: [params.id],
      activation: { aliases: params.aliases || [] },
      ownership: { tools: params.tools, capabilities: params.capabilities || [] },
    },
    contracts: {
      tools: params.tools,
      capabilities: params.capabilities || [],
      connectors: [params.id],
    },
  } as any;
}

const github = connector({
  id: 'github',
  name: 'GitHub',
  tools: [
    'connector_github_list_prs',
    'connector_github_merge_pr',
    'connector_github_list_commits',
  ],
  capabilities: ['repositories', 'pull_requests', 'issues'],
  aliases: ['git', 'pull request', 'pr', 'commit', 'push', 'merge'],
});
const vercel = connector({
  id: 'vercel',
  name: 'Vercel',
  tools: [
    'connector_vercel_list_deployments',
    'connector_vercel_redeploy',
    'connector_vercel_env',
  ],
  capabilities: ['deployments', 'hosting', 'projects', 'environment'],
  aliases: ['deploy', 'deployment', 'preview', 'environment', 'env', 'project', 'projects'],
});
const futurePlugin = connector({
  id: 'future_crm',
  name: 'Future CRM',
  tools: ['connector_future_crm_list_pipelines', 'connector_future_crm_update_pipeline'],
  capabilities: ['pipelines', 'contacts'],
});

function fakeRegistry(connectedIds: string[]) {
  const connected = new Set(connectedIds);
  const extensions = [github, vercel, futurePlugin];
  return {
    listExtensions: () => extensions,
    getConnector: (id: string) => ({ isConnected: () => connected.has(id) }),
  };
}

const githubPlan = planMessageExtensionActivation({
  message: 'Review the open PRs, inspect the commits, and merge the fix.',
  registry: fakeRegistry(['github']),
});
assert.deepEqual(githubPlan.categories, ['external_apps']);
assert.equal(githubPlan.entries.some((entry) => entry.extensionId === 'github'), true);

const githubPushPlan = planMessageExtensionActivation({
  message: 'Push the latest commit to the repository.',
  registry: fakeRegistry(['github']),
});
assert.deepEqual(githubPushPlan.categories, ['external_apps']);

const disconnectedGitHubPlan = planMessageExtensionActivation({
  message: 'Look into my GitHub connector tools.',
  registry: fakeRegistry([]),
});
assert.deepEqual(disconnectedGitHubPlan.categories, []);
assert.deepEqual(disconnectedGitHubPlan.blockedExtensionIds, ['github']);

const setupPlan = planMessageExtensionActivation({
  message: 'Connect GitHub with OAuth.',
  registry: fakeRegistry([]),
});
assert.deepEqual(setupPlan.categories, ['integration_admin']);
assert.equal(setupPlan.entries.some((entry) => entry.extensionId === 'github' && entry.category === 'external_apps'), false);

const vercelPlan = planMessageExtensionActivation({
  message: 'Look at my Vercel deployments and preview projects.',
  registry: fakeRegistry(['vercel']),
});
assert.deepEqual(vercelPlan.categories, ['external_apps']);
assert.equal(vercelPlan.entries.some((entry) => entry.extensionId === 'vercel'), true);

const disconnectedVercelPlan = planMessageExtensionActivation({
  message: 'Deploy this to Vercel.',
  registry: fakeRegistry([]),
});
assert.deepEqual(disconnectedVercelPlan.categories, []);
assert.deepEqual(disconnectedVercelPlan.blockedExtensionIds, ['vercel']);

const futurePluginPlan = planMessageExtensionActivation({
  message: 'Review the pipeline and update the deployment record.',
  registry: fakeRegistry(['future_crm']),
});
assert.deepEqual(futurePluginPlan.categories, ['external_apps']);
assert.equal(futurePluginPlan.entries.some((entry) => entry.extensionId === 'future_crm'), true);

const meaningPlan = planMessageExtensionActivation({
  message: 'What is GitHub?',
  registry: fakeRegistry(['github']),
});
assert.deepEqual(meaningPlan.categories, []);

const suppressedPlan = planMessageExtensionActivation({
  message: 'Do not call any tools; review my PR and summarize the risk.',
  registry: fakeRegistry(['github']),
});
assert.deepEqual(suppressedPlan.categories, [], 'explicit no-tool instructions must suppress connector activation');
assert.deepEqual(suppressedPlan.entries, [], 'explicit no-tool instructions must not expose connector entries');

const gerundSuppressedPlan = planMessageExtensionActivation({
  message: 'Without using any tools, review my PR and summarize the risk.',
  registry: fakeRegistry(['github']),
});
assert.deepEqual(gerundSuppressedPlan.categories, [], 'gerund no-tool instructions must suppress connector activation');
assert.deepEqual(gerundSuppressedPlan.entries, [], 'gerund no-tool instructions must not expose connector entries');

// Dec 9 2026 regression: tool contract names are verb_object strings. Splitting
// them into words made "review" (connector_github_create_review) and "liked"
// (x_api_get_liked_posts) connector triggers, so a request to review other
// Prometheus planning chats suggested external_apps instead of thread ops.
// Tool names still contribute their object nouns (repos, emails, charges...),
// minus a verb/generic stoplist. Fixtures are the REAL bundled connector
// manifests, every connector marked connected, so manifest drift is caught.
function loadBundledConnectorRecords(): any[] {
  const root = path.join(__dirname, 'bundled', 'connectors');
  const records: any[] = [];
  for (const dir of fs.readdirSync(root).sort()) {
    const file = path.join(root, dir, 'prometheus.extension.json');
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Mirrors runtime-registry registerManifest/descriptorContracts.
    records.push({
      id: manifest.id,
      manifest,
      activation: manifest.activation || { onStartup: manifest.enabledByDefault === true },
      contracts: {
        tools: manifest.contracts?.tools || manifest.ownership?.tools,
        capabilities: manifest.contracts?.capabilities || manifest.ownership?.capabilities,
        connectors: manifest.contracts?.connectors || (manifest.kind === 'connector' ? [manifest.id] : undefined),
      },
    });
  }
  return records;
}
const bundledRecords = loadBundledConnectorRecords();
for (const id of ['github', 'gmail', 'x', 'vercel', 'stripe', 'instagram', 'tiktok', 'notion', 'obsidian', 'slack', 'reddit']) {
  assert.ok(bundledRecords.some((record) => record.id === id), `bundled connector manifest missing: ${id}`);
}
const realisticRegistry = {
  listExtensions: () => bundledRecords,
  getConnector: () => ({ isConnected: () => true }),
};
const connectorIds = (message: string) => [...new Set(
  planMessageExtensionActivation({ message, registry: realisticRegistry }).entries
    .filter((entry) => entry.category === 'external_apps')
    .map((entry) => entry.extensionId),
)].sort();
const dec9Message = 'Can we look at thr original reference art vs the current world and stuff\n\n'
  + 'The reference art i liked - not just what we henerated etc bc i didnt like a few of em but i named the ones i did\n\n'
  + 'Review the planing yhreads etx';
for (const message of [
  dec9Message,
  'Can we look at the original reference art vs the current world and stuff. Review the planning threads etc',
  'Review the planning threads.',
  'Send the summary to the other chat and run the check again.',
  'Add a note and review the code.',
  'I liked that answer, check the history.',
]) {
  const plan = planMessageExtensionActivation({ message, registry: realisticRegistry });
  assert.deepEqual(plan.categories, [], `generic verbs/tags must not suggest connectors: ${message} -> ${JSON.stringify(plan.entries)}`);
}
// Domain nouns from tool names and manifest aliases still route.
const nounProbes: Array<{ message: string; includes: string[]; excludes?: string[] }> = [
  { message: 'Read my latest emails', includes: ['gmail'] },
  { message: 'Update the Gmail labels', includes: ['gmail'] },
  { message: 'List my repos', includes: ['github'] },
  { message: 'Check CI on my repo', includes: ['github'] },
  { message: 'Post this to X', includes: ['x'], excludes: ['reddit', 'slack', 'linkedin'] },
  { message: 'Like that post and follow the author', includes: ['x'], excludes: ['reddit', 'slack', 'linkedin'] },
  { message: 'Redeploy the app', includes: ['vercel'] },
  { message: 'Show recent charges and customers', includes: ['stripe'], excludes: ['x'] },
  { message: 'Check the Stripe balance and products', includes: ['stripe'], excludes: ['github'] },
  { message: 'Show my insights and media', includes: ['instagram'] },
  { message: 'Publish the video', includes: ['tiktok'] },
  { message: 'Query the database and append the results', includes: ['notion'] },
];
for (const probe of nounProbes) {
  const ids = connectorIds(probe.message);
  for (const id of probe.includes) assert.ok(ids.includes(id), `${probe.message} should route to ${id}; got ${ids.join(',') || 'none'}`);
  for (const id of probe.excludes || []) assert.ok(!ids.includes(id), `${probe.message} must not route to ${id}; got ${ids.join(',')}`);
}
const reviewPrPlan = planMessageExtensionActivation({ message: 'Review the PR and leave comments.', registry: realisticRegistry });
assert.deepEqual(reviewPrPlan.categories, ['external_apps']);
assert.equal(reviewPrPlan.entries.some((entry) => entry.extensionId === 'github'), true);
const tweetsPlan = planMessageExtensionActivation({ message: 'Show my recent tweets and mentions.', registry: realisticRegistry });
assert.equal(tweetsPlan.entries.some((entry) => entry.extensionId === 'x' && entry.category === 'external_apps'), true);
const explicitXTool = planMessageExtensionActivation({ message: 'Call x_api_get_liked_posts for my account.', registry: realisticRegistry });
assert.equal(explicitXTool.entries.some((entry) => entry.extensionId === 'x' && entry.reason === 'explicit_tool'), true);

console.log('[activation-planner.regression] connected-only provider activation, domain triggers, setup routing, future-plugin metadata, meaning-question suppression, tool-name verb exclusion and real-manifest noun routing passed');
