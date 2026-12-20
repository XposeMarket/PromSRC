// Provider-facing projections only. Authoritative schemas, dispatch, allowlists,
// permission checks and replay use their existing contracts.
const brief: Record<string, string> = {
  workspace_read: 'Read path by start_line/num_lines or batch_read files:[{filename,start_line?,num_lines?}]. Search by pattern. Follow returned continuations.',
  workspace_edit: 'Native edits. Use find_replace for exact changes or patchset for ordered edits. Create complete files in one call when possible.',
  workspace_run: 'Required action: run for bounded commands, start for persistent processes. Wait on a returned runId rather than polling. Outside workspace: approval by default; Lite retains hard blocks.',
  workspace_git: 'Git operations. cwd applies to status/diff/log; other actions use the workspace root. Existing approvals apply.',
  workspace_safety: 'Snapshots, restore, revert and scans. Preview patches with workspace_edit.',
  workspace_code_nav: 'JS/TS outline, symbols, definitions and references. For other languages use text search.',
  background_ops: 'Spawn independent workers; results join this turn. Use wait for completion, follow_up for a finished worker (new ID), steer for an active one.',
  delivery_send: 'Send mid-turn or to another channel. For final proof embed workspace media in markdown. Default destination: origin.',
  memory: 'Search durable facts or recall indexed evidence. Open saved references by ID. Write supersedes conflicts; update/delete target one bullet. Managers and agents use private memory only.',
  timer: 'One-off main-chat timers only. Default run executes the instruction; notify posts a reminder without inference. Not recurring.',
};

const hints: Record<string, Record<string, string>> = {
  workspace_run: {
    command: 'Shell syntax. On Windows prefer program+argv or search for single commands. Never combine forms. Use cwd, explicit rg path.',
    program: 'Windows captured run with literal argv.',
    search: 'Windows rg; literal by default, directory defaults to cwd.',
    parallel_safe: 'Independent non-elevated runs/starts only, distinct parallel_key per mutable resource.',
    parallel_key: 'Shared keys serialize.',
  },
  background_ops: {
    work_dir: 'Accessible absolute working directory; sets relative paths and default cwd.',
    tool_categories: 'Starting categories beyond core. Not inferred from prompt; workers can request more.',
    wait_ms: 'Returns early when all finish. Prefer a generous wait.',
    model: 'Provider model ID override. Defaults to background task routing.',
  },
};

export function scheduleInspection(text: string): boolean {
  return /\b(?:list|inspect|show|view|check|read|history|status|logs?|outputs?)\b/i.test(text)
    && /\b(?:schedules?|scheduled jobs?|cron|automations?)\b/i.test(text)
    && !/\b(?:create|add|set|change|edit|update|patch|pause|enable|disable|resume|delete|remove|run|start|stop|cancel|heartbeat|reschedule|fix|restart)\b/i.test(text);
}

export function turnContracts(tools: any[], inspectSchedules = false): any[] {
  const hasReader = tools.some(t => t.function?.name === 'workspace_read');
  const output: any[] = [];
  for (const tool of tools) {
    const fn = tool.function;
    const name = fn?.name;
    if (hasReader && name === 'read_files_batch') continue;
    if (inspectSchedules && ['schedule_job_patch', 'update_heartbeat', 'schedule_job_stuck_control'].includes(name)) continue;
    if (inspectSchedules && name === 'schedule_job') {
      const { limit } = fn.parameters.properties;
      output.push({ ...tool, function: { ...fn, description: 'List schedules. For management explicitly request automation_scheduling to expand this compact view.',
        parameters: { ...fn.parameters, properties: { action: { type: 'string', enum: ['list'] }, limit } } } });
      continue;
    }
    if (!Object.hasOwn(brief, name)) { output.push(tool); continue; }
    const properties = { ...fn.parameters.properties };
    for (const [key, description] of Object.entries(hints[name] || {})) {
      if (properties[key]) properties[key] = { ...properties[key], description };
    }
    output.push({ ...tool, function: { ...fn, description: brief[name], parameters: { ...fn.parameters, properties } } });
  }
  return output;
}
