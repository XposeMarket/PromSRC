/**
 * Prompt lint for every agent role (2026-11-29 prompt audit, item 1).
 *
 * Renders the instruction text each role receives (role registry rules,
 * operating rules, the [TOOLS] menu) and fails when the text:
 *  - names a tool the runtime does not know (stale or misspelled names),
 *  - names a schema-hidden compatibility tool without saying it is retired or
 *    a compatibility alias,
 *  - names a tool that role never receives and gives no way to load it (the
 *    tool's category is not named in the same paragraph),
 *  - repeats the same sentence twice,
 * and checks the derived [TOOLS] core line against the real core surface.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-role-lint-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

type Role = 'main' | 'autonomous' | 'agent' | 'worker' | 'team_manager' | 'team_member';

interface RoleFixture {
  role: Role;
  texts: Array<{ label: string; text: string }>;
  /** Tools this role can call without loading anything. */
  available: Set<string>;
  /** Mentions allowed without being callable, with the reason. */
  allowed: Record<string, string>;
}

const TOOL_TOKEN = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
const RETIRED_OR_ALIAS = /\b(retired|compatibility|compat alias|legacy)\b/i;

/** Snake_case tokens outside quotes: quoted tokens are action values (action:"find_replace"), not tool names. */
function toolTokens(paragraph: string): string[] {
  const out: string[] = [];
  for (const m of paragraph.matchAll(TOOL_TOKEN)) {
    const before = paragraph[(m.index || 0) - 1] || '';
    if (before === '"' || before === "'") continue;
    out.push(m[0]);
  }
  return out;
}

/** Parameter names documented in a call mention: team_ops_wrapper(action:"x", team_id="t", agent_id, message, background?). */
function callParamNames(inner: string): string[] {
  const pieces: string[] = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (const ch of inner) {
    if (quote) { if (ch === quote) quote = ''; current += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    if (ch === '}' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) { pieces.push(current); current = ''; continue; }
    current += ch;
  }
  pieces.push(current);
  return pieces
    .map((piece) => piece.trim().match(/^([a-z_][a-z0-9_]*)\??\s*(?:[:=]|$)/)?.[1] || '')
    .filter(Boolean);
}

function paragraphs(text: string): string[] {
  return text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

function sentences(text: string): string[] {
  return text
    .split(/\n|(?<=[.!?])\s+/)
    .map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter((s) => s.length >= 50);
}

async function main() {
  const toolBuilder = await import('../gateway/tool-builder');
  const { buildTools, getToolCategory, isSchemaHiddenCompatToolName } = toolBuilder;
  const policy = await import('../gateway/chat/tool-dispatch-policy');
  const registry = await import('./role-instructions');
  const { buildOperatingInstructions } = await import('./operating-instructions');
  const { buildToolsContext } = await import('../gateway/prompt-context');

  const deps = { getMCPManager: () => ({ getAllTools: () => [] }), skipDynamicExtensionTools: true } as any;
  const names = (tools: any[]) => new Set<string>(tools.map((t: any) => String(t?.function?.name || '')));
  const core = names(buildTools(deps, new Set()));
  const surface = (categories: string[]) => names(buildTools(deps, new Set(categories)));
  const visibleDefs = buildTools(deps, undefined) as any[];
  const visible = names(visibleDefs);
  // Schema properties the model actually sees, for documented-parameter checks.
  const schemaProps = new Map<string, Set<string>>(visibleDefs.map((def: any) => [
    String(def?.function?.name || ''),
    new Set(Object.keys(def?.function?.parameters?.properties || {})),
  ]));
  const PARAM_LINTED_TOOLS = /\b(team_ops_wrapper|team_collab_ops|background_ops)\(([^()]*)\)/g;
  const isKnown = (name: string) => visible.has(name) || isSchemaHiddenCompatToolName(name);
  const minus = (set: Set<string>, drop: readonly string[]) => new Set([...set].filter((n) => !drop.includes(n)));

  // 1. The derived [TOOLS] core line only names real, schema-visible core tools.
  for (const group of registry.CORE_TOOL_GROUPS) {
    for (const tool of group.tools) {
      assert.ok(core.has(tool), `CORE_TOOL_GROUPS names ${tool}, which is not a schema-visible core tool`);
      assert.equal(getToolCategory(tool), null, `${tool} must be core (no category)`);
    }
  }
  const workerLine = registry.buildCoreToolsLine('worker');
  for (const withheld of policy.BACKGROUND_WORKER_WITHHELD_TOOL_NAMES) {
    assert.ok(!new RegExp(`\\b${withheld}\\b`).test(workerLine), `worker [TOOLS] line must not offer ${withheld}`);
  }
  const agentLine = registry.buildCoreToolsLine('agent');
  for (const withheld of policy.NON_MAIN_AGENT_WITHHELD_TOOL_NAMES) {
    assert.ok(!new RegExp(`\\b${withheld}\\b`).test(agentLine), `agent [TOOLS] line must not offer ${withheld}`);
  }
  // set_current_model moved to model_management (2026-11-30); the live switch loads on demand.
  assert.match(registry.buildCoreToolsLine('main'), /tool_search\/tool_call to find and run any unloaded tool, switch_model\)/);
  assert.doesNotMatch(registry.buildCoreToolsLine('main'), /set_current_model|request_final_action_approval/);

  // 2. Role fixtures: the text each role receives and what it can call.
  const NON_MAIN = policy.NON_MAIN_AGENT_WITHHELD_TOOL_NAMES;
  const WORKER = [...policy.BACKGROUND_WORKER_WITHHELD_TOOL_NAMES, ...NON_MAIN];
  const plus = (set: Set<string>, extra: string[]) => new Set([...set, ...extra]);
  const spawnedAgentPlanTools = {
    bg_plan_declare: 'describes the phase tools a spawned agent gets, not a call for this role',
    bg_plan_advance: 'describes the phase tools a spawned agent gets, not a call for this role',
  };
  const fixtures: RoleFixture[] = [
    {
      role: 'main',
      texts: [
        { label: '[TOOLS] fresh chat', text: buildToolsContext(new Set(), { audience: 'main' }) },
        { label: '[TOOLS] workspace_write active', text: buildToolsContext(new Set(['workspace_write']), { audience: 'main' }) },
        { label: 'operating rules', text: buildOperatingInstructions({ executionMode: 'interactive' }) },
        { label: 'operating rules (goal)', text: buildOperatingInstructions({ executionMode: 'interactive', activeGoal: true }) },
      ],
      available: plus(surface(['workspace_write']), ['complete_plan_step']),
      allowed: {
        ...spawnedAgentPlanTools,
        set_agent_model: 'contrast reference: model routing says not to use it for live model switches',
      },
    },
    {
      role: 'autonomous',
      texts: [
        { label: '[TOOLS]', text: buildToolsContext(new Set(), { audience: 'autonomous' }) },
        ...['background_task', 'proposal_execution', 'heartbeat', 'cron'].map((mode) => ({
          label: `execution mode ${mode}`,
          text: `${registry.buildExecutionModeRules(mode)}\n\n${buildOperatingInstructions({ executionMode: mode })}`,
        })),
      ],
      available: plus(core, ['step_complete', 'complete_plan_step']),
      allowed: { ...spawnedAgentPlanTools, set_agent_model: 'contrast reference in model routing' },
    },
    {
      role: 'agent',
      texts: [
        { label: '[TOOLS]', text: buildToolsContext(new Set(), { audience: 'agent' }) },
        { label: 'execution mode background_agent', text: registry.buildExecutionModeRules('background_agent') },
        { label: 'operating rules', text: buildOperatingInstructions({ executionMode: 'background_agent' }) },
        { label: 'operating rules (durable plan)', text: buildOperatingInstructions({ executionMode: 'background_agent', hasDurableTaskPlan: true }) },
      ],
      available: plus(minus(core, NON_MAIN), ['bg_plan_declare', 'bg_plan_advance', 'step_complete']),
      allowed: {
        declare_plan: 'negative reference: the background plan rule says not to use it',
        complete_plan_step: 'negative reference: the background plan rule says not to use it',
      },
    },
    {
      role: 'worker',
      texts: [
        { label: '[TOOLS]', text: buildToolsContext(new Set(), { audience: 'worker' }) },
        { label: 'operating rules', text: buildOperatingInstructions({ executionMode: 'background_agent' }) },
      ],
      available: plus(minus(core, WORKER), ['bg_plan_declare', 'bg_plan_advance', 'step_complete']),
      allowed: {
        declare_plan: 'negative reference: the background plan rule says not to use it',
        complete_plan_step: 'negative reference: the background plan rule says not to use it',
      },
    },
    {
      role: 'team_manager',
      texts: [
        { label: 'execution mode', text: registry.buildExecutionModeRules('team_manager') },
        { label: 'manager rules', text: registry.buildTeamManagerRules('team_lint') },
        { label: 'continuation', text: registry.buildTeamManagerContinuation(2) },
        { label: 'review prompt', text: registry.TEAM_MANAGER_REVIEW_PROMPT },
        { label: 'verify instruction', text: registry.TEAM_MANAGER_VERIFY_INSTRUCTION },
      ],
      available: minus(surface(['workspace_write', 'agents_and_teams']), NON_MAIN),
      allowed: {
        internal_watch: 'negative reference: managers are told not to create watches',
        reply_to_team: 'names the main agent\'s tool so the manager can ask main to use it',
      },
    },
    {
      role: 'team_member',
      texts: [
        { label: 'execution mode', text: registry.buildExecutionModeRules('team_subagent') },
        { label: 'collaboration rules', text: registry.buildTeamMemberCollaborationRules() },
        { label: 'finish rules', text: registry.buildTeamMemberFinishRules() },
        { label: 'parallel rules', text: registry.buildTeamMemberParallelRules('/tmp/team') },
        { label: 'room rules', text: registry.TEAM_MEMBER_ROOM_RULES },
        { label: 'direct chat rule', text: registry.TEAM_MEMBER_DIRECT_ROOM_POST_RULE },
      ],
      available: plus(minus(core, NON_MAIN), ['team_collab_ops']),
      allowed: { write_proposal: 'negative reference: members must not call it' },
    },
  ];

  // 3. Lint every paragraph of every role text.
  const lintText = (fixture: RoleFixture, label: string, text: string): string[] => {
    const found: string[] = [];
    for (const paragraph of paragraphs(text)) {
      for (const match of paragraph.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(/g)) {
        if (!isKnown(match[1])) found.push(`${fixture.role} / ${label}: calls unknown tool ${match[1]}(...)`);
      }
      for (const call of paragraph.matchAll(PARAM_LINTED_TOOLS)) {
        const props = schemaProps.get(call[1]);
        if (!props || props.size === 0) continue;
        for (const param of callParamNames(call[2])) {
          if (!props.has(param)) found.push(`${fixture.role} / ${label}: ${call[1]}(...) documents parameter "${param}", which its schema does not have`);
        }
      }
      const mentioned = new Set(toolTokens(paragraph).filter(isKnown));
      const where = `${fixture.role} / ${label} [${paragraph.slice(0, 48).replace(/\s+/g, ' ')}...]`;
      for (const tool of mentioned) {
        if (fixture.available.has(tool) || fixture.allowed[tool]) continue;
        if (isSchemaHiddenCompatToolName(tool)) {
          if (!RETIRED_OR_ALIAS.test(paragraph)) found.push(`${where}: names schema-hidden ${tool} without marking it retired/compatibility`);
          continue;
        }
        const category = getToolCategory(tool);
        if (category && paragraph.includes(String(category))) continue;
        found.push(`${where}: names ${tool} (${category || 'core'}) which this role does not have, with no way to load it in the same paragraph`);
      }
    }
    const seen = new Map<string, number>();
    for (const sentence of sentences(text)) seen.set(sentence, (seen.get(sentence) || 0) + 1);
    for (const [sentence, count] of seen) {
      if (count > 1) found.push(`${fixture.role} / ${label}: repeats "${sentence.slice(0, 90)}..." ${count}x`);
    }
    return found;
  };

  // Negative controls: the lint must catch each class of defect it exists for.
  const workerFixture = fixtures.find((f) => f.role === 'worker')!;
  const memberFixture = fixtures.find((f) => f.role === 'team_member')!;
  const dup = 'Always verify the result before reporting it back to the manager as done.';
  assert.ok(lintText(workerFixture, 'control', 'Call update_schedule_memory(note) when done.').some((f) => f.includes('unknown tool update_schedule_memory')), 'catches unknown tools');
  assert.ok(lintText(workerFixture, 'control', 'Use background_spawn(prompt) for parallel work.').some((f) => f.includes('schema-hidden background_spawn')), 'catches hidden legacy names');
  assert.ok(lintText(workerFixture, 'control', 'Switch with set_current_model when the task is light.').some((f) => f.includes('names set_current_model')), 'catches withheld tools');
  assert.ok(lintText(memberFixture, 'control', 'Dispatch work with team_ops_wrapper(action:"dispatch").').some((f) => f.includes('names team_ops_wrapper')), 'catches tools a member never gets');
  assert.ok(lintText(workerFixture, 'control', `${dup}\n${dup}`).some((f) => f.includes('repeats')), 'catches repeated sentences');
  const managerFixture = fixtures.find((f) => f.role === 'team_manager')!;
  assert.ok(lintText(managerFixture, 'control', 'Ask with team_ops_wrapper(action:"request_member_turn", team_id, agent_id, prompt).').some((f) => f.includes('parameter "prompt"')), 'catches documented parameters the schema lacks');

  const failures: string[] = [];
  for (const fixture of fixtures) {
    for (const { label, text } of fixture.texts) {
      assert.ok(text.trim().length > 0, `${fixture.role} ${label} rendered empty`);
      failures.push(...lintText(fixture, label, text));
    }
  }
  assert.deepEqual(failures, [], `role instruction lint failures:\n${failures.join('\n')}`);

  // 4. Team member turns always get team_collab_ops; managers preload team tools.
  const { TEAM_MANAGER_PRELOADED_CATEGORIES } = await import('../gateway/teams/team-coordinator');
  assert.ok(TEAM_MANAGER_PRELOADED_CATEGORIES.includes('agents_and_teams'), 'managers preload agents_and_teams');
  const handleChatSrc = fs.readFileSync(path.join(__dirname, '../gateway/routes/chat/pipeline/handle-chat.ts'), 'utf8');
  assert.match(handleChatSrc, /addToolDefIfMissing\(next, 'team_collab_ops'\)/, 'team member turns inject team_collab_ops');

  console.log(`role instructions lint: ${fixtures.length} roles, ${fixtures.reduce((n, f) => n + f.texts.length, 0)} texts: PASS`);
}

main().then(() => process.exit(0)).catch((err) => { console.error(err?.message || err); process.exit(1); });
