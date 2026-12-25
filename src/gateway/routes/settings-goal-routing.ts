// Models and switches for the main-chat Goal helpers (summary compactor and completion check).

export const MAIN_CHAT_GOAL_ROUTING_DEFAULTS = {
  compactionModel: '',
  compactionReasoning: '',
  completionVerificationEnabled: true,
  verifierModel: '',
  verifierReasoning: '',
};

function normalizeAuxReasoning(value: unknown): string {
  const effort = String(value || '').trim().toLowerCase();
  if (effort === 'none' || effort === 'minimal') return 'low';
  return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort) ? effort : '';
}

export function mergeMainChatGoalRouting(incoming: any, existing: any): Record<string, any> {
  const source = incoming && typeof incoming === 'object' ? incoming : {};
  const current = existing && typeof existing === 'object' ? existing : {};
  const currentWithoutLegacyJudge = { ...current };
  delete currentWithoutLegacyJudge.judgeModel;
  delete currentWithoutLegacyJudge.judgeReasoning;
  return {
    ...currentWithoutLegacyJudge,
    compactionModel: String(source.compactionModel ?? current.compactionModel ?? '').trim(),
    compactionReasoning: normalizeAuxReasoning(source.compactionReasoning ?? current.compactionReasoning),
    completionVerificationEnabled: (source.completionVerificationEnabled ?? current.completionVerificationEnabled) !== false,
    verifierModel: String(source.verifierModel ?? current.verifierModel ?? '').trim(),
    verifierReasoning: normalizeAuxReasoning(source.verifierReasoning ?? current.verifierReasoning),
  };
}
