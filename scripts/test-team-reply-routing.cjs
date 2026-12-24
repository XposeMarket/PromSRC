// Run in its own process: node --require tsx/cjs scripts/test-team-reply-routing.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-team-reply-'));
process.env.PROMETHEUS_DATA_DIR = root;
const workspace = process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(workspace);

// Stub just the two runner modules before loading the dispatcher. No model or real team can run.
function stubRunner(moduleName, methods) {
  const id = require.resolve(`../src/gateway/teams/${moduleName}.ts`);
  assert.ok(!require.cache[id], `runner already loaded: ${moduleName}`);
  require.cache[id] = { id, filename: id, loaded: true, exports: methods };
}

async function main() {
  let members, managers, release, rejectId;
  stubRunner('team-member-room', { async runTeamMemberRoomTurn(teamId, id, prompt, options) {
    members.push({ teamId, id, prompt, options });
    await new Promise(resolve => release.push(resolve));
    if (id === rejectId) throw new Error('fixture member rejected');
    return { success: true };
  } });
  stubRunner('team-manager-runner', { async handleManagerConversation(teamId, prompt, _broadcast, resume) {
    managers.push({ teamId, prompt, resume });
  } });
  const { getConfig } = require('../src/config/config.ts');
  const dir = getConfig().getConfigDir();
  assert.ok(dir === root || dir.startsWith(root + path.sep), `store not isolated: ${dir}`);
  const { getManagedTeam } = require('../src/gateway/teams/managed-teams.ts');
  const { normalizeAgentTeamWrapperTool } = require('../src/gateway/agents-runtime/wrapper-normalizers.ts');
  const { executeRegisteredCapabilityTool } = require('../src/gateway/agents-runtime/capabilities/registry.ts');
  const rows = [ // name, message prefix, route, expected runner IDs, failing runner
    ['manager', '[TO_MANAGER] ', 'manager', []],
    ['direct', '[ASK_AGENT:@AL-PHA] ', 'member', ['alpha']],
    ['broadcast', '[BROADCAST_TO_TEAM] ', 'team', ['alpha', 'beta']],
    ['default', '', 'team', ['alpha', 'beta']],
    ['partial', '[BROADCAST_TO_TEAM] ', 'team', ['alpha', 'beta'], 'beta'],
    ['all-paused', '', 'team', []],
    ['paused-direct', '[ASK_AGENT:quiet] ', 'member', ['quiet']],
    ['unknown', '[ASK_AGENT:absent] ', 'error', []],
  ];
  const teams = rows.map(([name]) => ({ id: `team_${name}`, name, purpose: 'test', currentFocus: 'test',
    subagentIds: ['alpha', 'beta', 'quiet'], agentPauseStates: Object.fromEntries(
      (name === 'all-paused' ? ['alpha', 'beta', 'quiet'] : ['quiet']).map(id => [id, { paused: true }])) }));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'managed-teams.json'), JSON.stringify({ version: 1, teams }));
  for (const [name, prefix, route, ids, failure] of rows) {
    const teamId = `team_${name}`, text = `reply fixture ${name}`, events = [];
    members = []; managers = []; release = []; rejectId = failure;
    const normalized = normalizeAgentTeamWrapperTool('team_ops_wrapper', { action: 'reply', teamId, content: prefix + text });
    const { handled, result } = await executeRegisteredCapabilityTool({ ...normalized,
      workspacePath: workspace, deps: { broadcastTeamEvent: e => events.push(e) }, sessionId: 'routing_regression' });
    assert.equal(handled, true);
    assert.equal(result.error, route === 'error', `${name}: ${result.result}`);
    assert.deepEqual(members.map(m => m.id), ids, name);
    for (const m of members) {
      assert.equal(m.teamId, teamId); assert.ok(m.prompt.includes(text));
      assert.ok(m.prompt.includes(route === 'member' ? '[DIRECT TEAM MESSAGE' : '[TEAM BROADCAST'));
      assert.equal(m.options.autoWakeSource, 'manager_message');
    }
    const team = getManagedTeam(teamId);
    assert.deepEqual(Object.keys(team.pendingMessages || {}).sort(), [...ids].sort());
    for (const id of ids) { assert.equal(team.pendingMessages[id].length, 1); assert.ok(team.pendingMessages[id][0].endsWith(text)); }
    const chats = (team.teamChat || []).filter(m => m.content === text);
    assert.equal(chats.length, route === 'error' ? 0 : 1); assert.equal(events.length, chats.length);
    if (route === 'error') { assert.match(result.result, /Could not find team member/); assert.equal(managers.length, 0); continue; }
    const receipt = JSON.parse(result.result);
    assert.equal(receipt.routed_to, route); assert.equal(chats[0].metadata.targetType, route);
    assert.equal(events[0].teamId, teamId); assert.equal(events[0].message, text);
    if (ids.length) assert.equal(managers.length, 0, 'manager must wait for members');
    for (const settle of release.slice(0, -1)) settle();
    if (release.length > 1) { await new Promise(resolve => setImmediate(resolve)); assert.equal(managers.length, 0, 'manager must wait for last member'); }
    release.at(-1)?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(managers.length, 1); assert.equal(managers[0].teamId, teamId);
    assert.equal(managers[0].resume, route === 'manager'); assert.ok(managers[0].prompt.includes(text));
    if (route !== 'manager') assert.ok(managers[0].prompt.includes(`to ${ids.length} unpaused member(s), and ${ids.length - (failure ? 1 : 0)} member room turn(s)`));
    console.log(`PASS ${name}: ${ids.join(',') || 'no members'}`);
  }
  console.log(`PASS ${rows.length} team reply routing cases (including unknown member rejection)`);
  const mainName = require('../src/config/config.ts').getAgentById('main').name;
  for (const entry of ['subagent-executor', 'capabilities/team-agent-helpers']) {
    const { getTeamChatTargetMetadata, appendAndBroadcastTeamChat } = require(`../src/gateway/agents-runtime/${entry}.ts`);
    for (const [input, targetType, targetId, targetLabel] of [
      [' all ', 'team', 'all', 'team'], ['manager', 'manager', 'manager', 'manager'],
      [' main ', 'member', 'main', mainName], ['absent', 'member', 'absent', 'absent'], ['', 'member', '', ''],
    ]) assert.deepEqual(getTeamChatTargetMetadata(input), { targetType, targetId, targetLabel });
    const team = getManagedTeam('team_direct');
    for (const mode of ['observer', 'throwing', 'missing']) {
      const content = `${entry}/${mode}`, calls = [];
      const deps = mode === 'missing' ? {} : { broadcastTeamEvent: e => { calls.push(e); if (mode === 'throwing') throw Error('offline'); } };
      const message = appendAndBroadcastTeamChat(deps, team, { from: 'user', fromName: 'Fixture', content });
      assert.equal(message.content, content);
      assert.deepEqual(getManagedTeam(team.id).teamChat.filter(m => m.content === content).map(m => m.id), [message.id]);
      assert.deepEqual(calls, mode === 'missing' ? [] : [{ type: 'team_chat_message', teamId: team.id, teamName: team.name, chatMessage: message, text: content, message: content }]);
    }
    console.log(`PASS ${entry}: 5 target labels and 3 chat/event cases`);
  }
}
process.exitCode = 1; // An unresolved promise must never look like a passing test.
main().finally(() => fs.rmSync(root, { recursive: true, force: true })).then(() => process.exit(0), err => { console.error(err); process.exit(1); });
