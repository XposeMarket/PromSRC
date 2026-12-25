// Agent execution panel.
import { escHtml } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { AGENT_STATUS } from '../shared.js';

// ---- Agent Execution Tracking ----
function spawnAgentExecution(agentName, taskPrompt, isSubagent = false) {
  const agentId = (isSubagent ? 'sub_' : 'main_') + (++window.agentIdCounter);
  const agentData = {
    id: agentId,
    name: agentName,
    status: AGENT_STATUS.ACTIVE,
    task: taskPrompt,
    logs: [],
    isSubagent: isSubagent,
    startTime: new Date(),
  };
  window.agentExecutionMap.set(agentId, agentData);
  renderAgentExecutionPanel();
  return agentId;
}

function addAgentLog(agentId, type, content) {
  const agentData = window.agentExecutionMap.get(agentId);
  if (!agentData) return;
  const ts = new Date().toLocaleTimeString();
  agentData.logs.push({ ts, type, content });
  // Keep only last 20 logs per agent
  if (agentData.logs.length > 20) agentData.logs.shift();
  renderAgentExecutionPanel();
}

function completeAgentExecution(agentId) {
  const agentData = window.agentExecutionMap.get(agentId);
  if (!agentData) return;
  agentData.status = AGENT_STATUS.COMPLETED;
  renderAgentExecutionPanel();
}

function pauseAgentExecution(agentId, reason) {
  const agentData = window.agentExecutionMap.get(agentId);
  if (!agentData) return;
  agentData.status = AGENT_STATUS.PAUSED;
  if (reason) addAgentLog(agentId, 'error', reason);
  renderAgentExecutionPanel();
}

function renderAgentExecutionPanel() {
  const panel = document.getElementById('agent-execution-panel');
  if (!panel) return;

  if (window.agentExecutionMap.size === 0) {
    panel.innerHTML = '<div style="padding:8px 12px;font-size:11px;color:var(--muted)">Waiting for task execution...</div>';
    return;
  }

  const agents = Array.from(window.agentExecutionMap.values()).sort((a, b) => a.startTime - b.startTime);
  panel.innerHTML = agents.map((agent) => {
    const statusClass = agent.status === AGENT_STATUS.ACTIVE
      ? 'active'
      : agent.status === AGENT_STATUS.COMPLETED ? 'completed' : 'paused';
    const arrow = agent.expanded ? '?' : '?';
    const logsHtml = agent.logs.length > 0
      ? agent.logs.map(log => `<div class="agent-log-entry"><span class="agent-log-entry-time">${escHtml(log.ts)}</span><span class="agent-log-entry-type">[${escHtml(log.type.toUpperCase())}]</span><span class="agent-log-entry-content">${escHtml(log.content)}</span></div>`).join('')
      : '<div style="color:var(--muted);opacity:0.6">No logs yet</div>';

    return `
      <div class="agent-item ${agent.expanded ? 'expanded' : ''}" onclick="toggleAgentPanel('${agent.id}')">
        <div class="agent-item-header">
          <span style="color:var(--muted);font-size:10px;min-width:12px">${arrow}</span>
          <div class="agent-item-name">${escHtml(agent.isSubagent ? '+- ' + agent.name : agent.name)}</div>
          <div class="agent-item-status ${statusClass}">${agent.status.toUpperCase()}</div>
        </div>
        <div class="agent-item-task">${escHtml(agent.task.substring(0, 70))}${agent.task.length > 70 ? '...' : ''}</div>
        <div class="agent-item-logs">${logsHtml}</div>
      </div>
    `;
  }).join('');
}

function toggleAgentPanel(agentId) {
  const agentData = window.agentExecutionMap.get(agentId);
  if (!agentData) return;
  agentData.expanded = !agentData.expanded;
  renderAgentExecutionPanel();
}
window.spawnAgentExecution = spawnAgentExecution;
window.addAgentLog = addAgentLog;
window.completeAgentExecution = completeAgentExecution;
window.pauseAgentExecution = pauseAgentExecution;
window.renderAgentExecutionPanel = renderAgentExecutionPanel;
window.toggleAgentPanel = toggleAgentPanel;

wsEventBus.on('agent_spawned', (msg) => {
  const agentId = spawnAgentExecution(msg.name || 'Subagent', msg.task || '', msg.isSubagent);
  if (msg.serverAgentId) {
    if (!window.agentIdMap) window.agentIdMap = {};
    window.agentIdMap[msg.serverAgentId] = agentId;
  }
});
wsEventBus.on('agent_log', (msg) => {
  const agentId = window.agentIdMap?.[msg.serverAgentId] || msg.agentId;
  if (agentId) addAgentLog(agentId, msg.logType || 'info', msg.content);
});
wsEventBus.on('agent_completed', (msg) => {
  const agentId = window.agentIdMap?.[msg.serverAgentId] || msg.agentId;
  if (agentId) completeAgentExecution(agentId);
});
wsEventBus.on('agent_paused', (msg) => {
  const agentId = window.agentIdMap?.[msg.serverAgentId] || msg.agentId;
  if (agentId) pauseAgentExecution(agentId, msg.reason);
});
