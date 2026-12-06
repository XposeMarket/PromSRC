// Manual catalog discovery only. Never use keyword overlap to admit an automatic offer.
const aliases: Record<string, string> = {
  tidy: 'cleanup', tidying: 'cleanup', refactoring: 'refactor', refactored: 'refactor',
  codebase: 'code', coding: 'code', modules: 'module', reorganize: 'organize', organization: 'organize',
};
const stop = new Set('a an and are as at by can do for from how i in into is it me my of on or our please that the these this to up use using with'.split(' '));
function tokens(value: string): Set<string> {
  const words = value.toLowerCase().replace(/\bclean(?:ing)?[ -]+up\b/g, 'cleanup').match(/[\p{L}\p{N}]+/gu) || [];
  return new Set(words.filter(w => !stop.has(w)).map(w => Object.hasOwn(aliases, w) ? aliases[w] : w));
}
export function catalogKeywordMatcher(query: string) {
  const wanted = tokens(query);
  return (skill: any) => {
    const weights = new Map<string, number>();
    const fields = new Set<string>();
    const add = (name: string, value: unknown, weight: number) => {
      for (const term of tokens(Array.isArray(value) ? value.join(' ') : String(value || ''))) {
        if (!wanted.has(term)) continue;
        fields.add(name);
        weights.set(term, Math.max(weight, weights.get(term) || 0));
      }
    };
    add('name', [skill.id, skill.name], 8);
    add('categories', skill.categories, 8);
    add('triggers', skill.triggers, 6);
    add('requiredTools', skill.requiredTools, 3);
    add('description', String(skill.description || '').split(/\b(?:do not use|not for)\b/i)[0], 2);
    const signals = skill.promptSignals || skill.manifest?.promptSignals;
    add('promptSignals', [...(signals?.phrases || []), ...(signals?.anyOf || []), ...(signals?.allOf || []).flat()], 6);
    const total = [...weights.values()].reduce((a,b) => a+b, 0);
    if (!total || (weights.size < 2 && wanted.size > 1 && (total < 6 || wanted.size > 3))) return;
    return { score: Math.min(95, 30 + 3 * total), matchedTerms: [...weights.keys()], matchedFields: [...fields] };
  };
}
