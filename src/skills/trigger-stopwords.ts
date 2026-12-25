/** Words ignored when matching a skill trigger. No imports, so any module can read it without touching the skills folder. */
export const SKILL_TRIGGER_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'for', 'of', 'and', 'or', 'with', 'in', 'on', 'at',
  'me', 'my', 'our', 'this', 'that', 'please',
]);
