import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TOOL_CATEGORY_REPRESENTATIVE_TOOLS,
  verifyToolCategorySurface,
} from './tool-category-provisioning';

const toolBuilderDeps = {
  getMCPManager: () => ({ getAllTools: () => [] }),
  skipDynamicExtensionTools: true,
};

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-tool-category-activation-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;

  try {
    const sessionApi = await import('./session');
    assert.ok(sessionApi.getSessionStorageDirectory().startsWith(root + path.sep), 'session storage must be disposable');
    const { buildTools, normalizeToolArgsForTool } = await import('./tool-builder');
    const { handleRequestToolCategory } = await import('./tool-category-request');
    const sessionId = 'tool_category_activation_regression';
    const category = 'browser_automation';
    const representative = TOOL_CATEGORY_REPRESENTATIVE_TOOLS[category]?.[0];
    assert.ok(representative, 'browser automation must have a representative tool');

    // This simulates an earlier explicit session activation. The later
    // request_tool_category call is allowed to add a turn scope, but a failed
    // provider rebuild must not erase the older session-level activation.
    sessionApi.activateToolCategory(sessionId, category, { scope: 'session' });
    const stateBeforeRequest = sessionApi.captureToolCategoryActivationState(sessionId, category);
    const requestResult = handleRequestToolCategory(
      { category, scope: 'turn' },
      sessionId,
    );
    assert.equal(requestResult.error, false, 'the real request_tool_category execution must succeed');
    assert.equal(sessionApi.getSession(sessionId).scopedToolCategoryActivations?.some((entry) => entry.category === category), true);

    const activated = sessionApi.getActivatedToolCategories(sessionId);
    const activatedSurface = buildTools(toolBuilderDeps, activated);
    const providerMissingRepresentative = activatedSurface.filter(
      (tool: any) => tool?.function?.name !== representative,
    );
    const failed = verifyToolCategorySurface(category, providerMissingRepresentative, {
      unboundedTools: activatedSurface,
    });
    assert.equal(failed.ok, false, 'provider removal must fail provisioning closed');

    // This is the same rollback boundary used by the chat route after the
    // actual request_tool_category tool has mutated session state.
    sessionApi.restoreToolCategoryActivationState(sessionId, stateBeforeRequest);
    const restoredSession = sessionApi.getSession(sessionId);
    assert.deepEqual(restoredSession.activatedToolCategories, [category], 'failed provisioning must preserve the prior session activation');
    assert.equal(
      restoredSession.scopedToolCategoryActivations?.some((entry) => entry.category === category),
      false,
      'failed provisioning must remove only the temporary turn activation',
    );

    // A healthy same-turn rebuild keeps the activation and exposes the
    // callable category before activation evidence is considered complete.
    const successfulRequest = handleRequestToolCategory(
      { category, scope: 'turn' },
      sessionId,
    );
    assert.equal(successfulRequest.error, false);
    const successfulSurface = buildTools(toolBuilderDeps, sessionApi.getActivatedToolCategories(sessionId));
    const successful = verifyToolCategorySurface(category, successfulSurface, {
      unboundedTools: successfulSurface,
    });
    assert.equal(successful.ok, true, 'same-turn provider rebuild must expose the activated representative');
    assert.equal(sessionApi.getActivatedToolCategories(sessionId).has(category), true);

    const aliasSessionId = 'tool_category_alias_normalization_regression';
    sessionApi.activateToolCategory(aliasSessionId, 'browser', { scope: 'session' });
    const aliasActivated = sessionApi.getActivatedToolCategories(aliasSessionId);
    assert.equal(aliasActivated.has('browser_automation'), true, 'legacy activation aliases must be stored canonically');
    assert.equal(aliasActivated.has('browser'), false, 'legacy activation aliases must not leak into session state');
    assert.deepEqual(
      normalizeToolArgsForTool('request_tool_category', 'category: model_management'),
      { category: 'model_management' },
      'shorthand category arguments must recognize every manifest alias',
    );

    // Automatic keyword activation has a second verification after the
    // provider cap/filter is applied. A failed final verification must restore
    // the exact pre-activation state and rebuild without advertising the
    // category. This mirrors the initial Chat route provisioning boundary.
    const automaticSessionId = 'tool_category_automatic_activation_regression';
    const automaticStateBefore = sessionApi.captureToolCategoryActivationState(automaticSessionId, category);
    sessionApi.activateToolCategory(automaticSessionId, category, { scope: 'turn' });
    const automaticSurface = buildTools(toolBuilderDeps, sessionApi.getActivatedToolCategories(automaticSessionId));
    const automaticProviderMissingRepresentative = automaticSurface.filter(
      (tool: any) => tool?.function?.name !== representative,
    );
    const automaticVerification = verifyToolCategorySurface(category, automaticProviderMissingRepresentative, {
      unboundedTools: automaticSurface,
      requestFilterActive: true,
    });
    assert.equal(automaticVerification.ok, false, 'the final capped provider surface must fail automatic provisioning');
    let automaticProvisioningRolledBack = false;
    if (!automaticVerification.ok) {
      sessionApi.restoreToolCategoryActivationState(automaticSessionId, automaticStateBefore);
      automaticProvisioningRolledBack = true;
    }
    assert.equal(automaticProvisioningRolledBack, true);
    assert.equal(
      sessionApi.getActivatedToolCategories(automaticSessionId).has(category),
      false,
      'failed automatic provisioning must not leave the category active',
    );
    const rebuiltAfterAutomaticRollback = buildTools(
      toolBuilderDeps,
      sessionApi.getActivatedToolCategories(automaticSessionId),
    );
    assert.equal(
      verifyToolCategorySurface(category, rebuiltAfterAutomaticRollback, {
        unboundedTools: rebuiltAfterAutomaticRollback,
      }).ok,
      false,
      'the rebuild after automatic rollback must no longer advertise the failed category',
    );

    const { TOOL_CATEGORY_IDS, TOOL_CATEGORY_MANIFEST, getRuntimeToolCategoryIds, normalizeManifestToolCategory } = await import('../runtime/tool-category-manifest');
    const { detectStrongToolCategoryIntent: detect, canAutoLoadToolCategory } = await import('../runtime/tool-category-strong-intent');
    const { detectKeywordToolCategories: hints } = await import('../runtime/tool-category-keyword-router');
    const { autoActivateToolCategories } = await import('./tool-category-auto-activation');
    const commands: Partial<Record<typeof TOOL_CATEGORY_IDS[number], string>> = {
      browser_automation: 'open localhost:3000', desktop_automation: 'capture my screen',
      agents_and_teams: 'create a managed team', workspace_write: 'run npm test',
      advanced_memory: 'review my memory claims', media_assets: 'download the video from https://example.org/a.mp4',
      media_generation: 'generate an image of a lake', automations: 'open the automation dashboard',
      automation_scheduling: 'schedule a job', automation_tasks: 'list my running tasks',
      automation_recovery: 'recover the interrupted request',
      automation_sessions: 'Go through the recent audit chats as well as do your own audit on everything',
      runtime_admin: 'restart the Prometheus gateway', integration_admin: 'list my MCP servers',
      proposal_admin: 'edit the pending proposal', composite_tools: 'list my saved composites',
      creative_basic: 'open the creative canvas', creative_image: 'show the image layers',
      creative_video: 'open the video editor', creative_hyperframes: 'render the HyperFrames project',
      creative_quality: 'check the render for text overflow', skills: 'audit my installed skills',
      model_management: 'switch to Astra', business: 'list my business entities',
    };
    const misses: string[] = [];
    for (const id of TOOL_CATEGORY_IDS) {
      for (const alias of TOOL_CATEGORY_MANIFEST[id].aliases) assert.equal(normalizeManifestToolCategory(alias), id);
      const explicit = detect(`load ${id}`);
      const sid = `matrix_${id}`;
      const response = handleRequestToolCategory({ category: id }, sid);
      const visible = getRuntimeToolCategoryIds().includes(id);
      assert.equal(response.error, !visible || id === 'prometheus_source_write', id);
      if (!canAutoLoadToolCategory(id)) {
        assert.deepEqual(explicit, [], id);
        console.log(id, visible ? 'explicit only / dynamic' : 'hidden');
        continue;
      }
      const command = commands[id];
      assert.ok(command, id);
      const loaded = autoActivateToolCategories(`${sid}_auto`, command, 0, undefined, { strongIntent: true }).map(x => x.category);
      assert.ok(sessionApi.getActivatedToolCategories(sid).has(id));
      const surface = buildTools(toolBuilderDeps, sessionApi.getActivatedToolCategories(`${sid}_auto`));
      if (id !== 'automations') {
        for (const wrapper of TOOL_CATEGORY_REPRESENTATIVE_TOOLS[id] || []) assert.deepEqual(detect(`use ${wrapper}`), [id], wrapper);
      }
      const result = verifyToolCategorySurface(id, surface, { unboundedTools: surface });
      console.log(id, `hint=${hints(command).has(id)} explicit=${explicit} auto=${loaded} surface=${result.ok || result.reason}`);
      if (explicit.join() !== id || loaded.join() !== id || !result.ok) misses.push(id);
      if (detect(`Don't ${command}`).length || detect(`Explain how to ${command}`).length) misses.push(`negative:${id}`);
    }
    assert.deepEqual(misses, []);
    assert.deepEqual(detect(`AUDITTTTT\n\n${commands.automation_sessions}\n\nFix whatever makes sense`), ['automation_sessions']);
    assert.deepEqual(detect('Please read my last two design conversations'), ['automation_sessions']);
    assert.deepEqual(detect('Use the Thread Ops tool'), ['automation_sessions']);
    assert.deepEqual(detect('Do not use the browser, just open the video editor'), ['creative_video']);
    assert.deepEqual(detect('load skills and activate creative_quality and use browser_act'), ['skills', 'creative_quality']);
    for (const [message, id] of [
      ['Could you please load skills?', 'skills'],
      ["Don't open localhost:3000\n\nGenerate an image of a lake", 'media_generation'],
      ['Do not use the tool browser_act, just open the video editor', 'creative_video'],
      ["Don't load the tool browser_act, generate an image of a lake", 'media_generation'],
      ["don't open the browser, just check my running tasks", 'automation_tasks'],
      ['no need to check the browser, but run git status', 'workspace_write'],
      ['Thread ops tool please', 'automation_sessions'], ['thread ops tool', 'automation_sessions'],
      ['use thread ops', 'automation_sessions'], ['Run git diff on the pull request', 'workspace_write'],
      ['read my recent Prometheus chats about Slack', 'automation_sessions'],
      ['read the last 3 chats', 'automation_sessions'],
      ['do not use the tool timer, just open the video editor', 'creative_video'],
      ["Don't open the browser\n\nor generate an image", 'media_generation'],
    ]) assert.deepEqual(detect(message), [id], message);
    for (const message of [
      'This regression checks whether we load skills', 'The app must not load skills',
      'read my recent Slack threads', 'show me my recent slack threads', 'load business data',
      'show my recent threads in Slack', 'read the last 3 chats from Discord',
      "Don't open the browser\nor generate an image", "Don't open the browser\nand generate an image",
      "Don't open the browser\nnor generate an image",
      'Use thread ops as the example in the regression doc', 'Check my running tasks component in the source code',
      'do not use any tools, open localhost:3000', 'no tools, run npm test',
      "why didn't thread ops load", 'the thread ops tool is broken in the router code',
      'use memory to remember that I like tea', 'I think we should run npm test later maybe',
      'explain thread ops', 'do not activate skills', '[BACKGROUND AGENT RESULT]load skills[/BACKGROUND AGENT RESULT]',
    ]) assert.deepEqual(detect(message), [], message);
    const blankLines = 'report.' + '\n'.repeat(16_000);
    for (const [label, input, limitMs] of [
      ['16,000 trailing newlines', blankLines, 50],
      ['16,000 trailing spaces', 'report.' + ' '.repeat(16_000), 50],
      // Keep the blank lines past normalization's trim so the delimiter regexes see them.
      ['16,000 interior newlines', blankLines + 'end', 50],
      ['5,000 words', 'use examples '.repeat(2500).trim(), 20],
    ] as const) {
      const timings = Array.from({ length: 7 }, () => {
        const start = performance.now();
        const result = detect(input);
        const elapsed = performance.now() - start;
        assert.deepEqual(result, []);
        return elapsed;
      }).sort((a, b) => a - b);
      console.log(`${label} detector median: ${timings[3].toFixed(2)} ms`);
      assert.ok(timings[3] < limitMs, `${label} detector median must be under ${limitMs} ms`);
    }
    console.log('tool category activation regression passed');
  } finally {
    try {
      const sessionApi = await import('./session');
      await sessionApi.flushPendingChatAuditWrites();
      await sessionApi.flushPendingSessionWrites();
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
