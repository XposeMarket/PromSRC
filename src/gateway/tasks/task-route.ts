import { getConfig } from '../../config/config';
import { normalizeReasoningEffort } from '../../providers/reasoning-capabilities';
import { resolveRetiredProviderModel } from '../../agents/model-routing';
import type { Proposal } from '../proposals/proposal-store';
import type { TaskRecord } from './task-store';

// A missing tier does not mean low risk. Only use a common default when both
// slots agree; otherwise preserve the primary fallback for unclassified work.
export function proposalRoute(proposal: Pick<Proposal, 'riskTier' | 'executorProviderId' | 'executorModel'>) {
  if (proposal.executorProviderId && proposal.executorModel) {
    return { executorProvider: `${proposal.executorProviderId}/${proposal.executorModel}`, executorSource: 'task_pin', executorReasoningEffort: undefined };
  }
  const cfg = getConfig().getConfig();
  const defaults = cfg.agent_model_defaults;
  const effort = cfg.agent_model_default_reasoning;
  const high = 'proposal_executor_high_risk', low = 'proposal_executor_low_risk';
  const slot = proposal.riskTier === 'low' ? low : proposal.riskTier === 'high' ? high : undefined;
  const ref = slot ? defaults?.[slot] : defaults?.[high] === defaults?.[low] ? defaults?.[high] : undefined;
  const level = slot ? effort?.[slot] : effort?.[high] === effort?.[low] ? effort?.[high] : undefined;
  return {
    executorProvider: ref || undefined,
    executorSource: ref ? `agent_model_defaults.${slot || 'proposal_executor_common'}` : 'primary',
    executorReasoningEffort: ref ? level : undefined,
  };
}

export function describeTaskRoute(task: TaskRecord) {
  const cfg = getConfig().getConfig();
  const defaults = cfg.agent_model_defaults;
  const proposal = task.sessionId?.startsWith('proposal_') || task.proposalExecution;
  const keys = task.teamSubagent ? ['team_subagent', 'subagent'] as const
    : task.subagentProfile ? ['background_spawn', 'main_chat'] as const : proposal ? [] as const : ['main_chat'] as const;
  const slot = task.executorProvider ? undefined : keys.find(key => defaults?.[key]);
  const ref = task.executorProvider || (slot && defaults?.[slot]) || '';
  const slash = ref.indexOf('/');
  const provider = slash > 0 ? ref.slice(0, slash) : cfg.llm?.provider || 'ollama';
  const settings = cfg.llm?.providers?.[provider];
  const model = resolveRetiredProviderModel(provider, String(ref.slice(slash + 1) || settings?.model || cfg.models?.primary || ''));
  // Explicit provider and mode defaults use captureTurnRouteSnapshot; an
  // unassigned proposal falls through without a snapshot.
  const effort = task.executorReasoningEffort || (slash > 0 ? cfg.agent_model_default_reasoning?.main_chat : undefined);
  return {
    provider: provider || null, model: model || null,
    reasoning_effort: normalizeReasoningEffort(provider, model || '', effort) || null,
    model_source: task.executorSource || (task.executorProvider ? 'task_pin' : slot ? `agent_model_defaults.${slot}` : 'primary'),
  };
}
