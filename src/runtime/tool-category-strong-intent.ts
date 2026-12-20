import { CORE_TOOL_GROUPS } from './role-instructions';
import { isExplicitToolSuppression, stripInjectedMessageBlocks } from './tool-category-keyword-router';
import { classifyToolFromManifest, TOOL_CATEGORY_IDS, type ToolCategoryId } from './tool-category-manifest';

/**
 * High-confidence tool-category intent: the only tier allowed to LOAD a
 * category before the model's first call of a turn.
 *
 * The broad keyword router (tool-category-keyword-router.ts) stays hint-only:
 * against 1,179 real turns its precision sat at the base rate (PR #957), so it
 * must never change the tool list. This tier only fires on wording that names
 * the surface or describes an unambiguous operation on it ("open
 * localhost:3000", "take a screenshot of my screen", "generate an image of",
 * "switch to Opus"). A miss costs one request_tool_category round, or nothing
 * at all now that calling an unloaded tool loads its category; a false load
 * costs schema tokens for about one turn (warm retention unloads unused
 * categories). Precision therefore matters more than recall here.
 *
 * Evaluated offline against real turns: benchmarks/.../scripts/strong-intent-eval.cjs.
 */

/** Never loaded implicitly: approval-gated source tools and the dynamic
 * connector/MCP surfaces (those run through the tool_search bridge instead). */
export const NEVER_AUTO_LOAD_TOOL_CATEGORIES: ReadonlySet<string> = new Set([
  'prometheus_source_read',
  'prometheus_source_write',
  'external_apps',
  'mcp_server_tools',
]);

export function canAutoLoadToolCategory(category: string | null | undefined): boolean {
  const id = String(category || '').trim();
  return Boolean(id) && !NEVER_AUTO_LOAD_TOOL_CATEGORIES.has(id);
}

/** At most this many categories are loaded by intent per message. */
export const MAX_STRONG_INTENT_CATEGORIES = 2;

function normalize(input: unknown): string {
  return String(input || '')
    .replace(/[’]/g, "'")
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .trim()
    .toLowerCase();
}

// Definition/explanation questions ("what is the browser tool", "how does
// desktop automation work") discuss a surface without operating it.
const MEANING_QUESTION = /^(?:what(?:'s| is| are| does)|how (?:does|do|is|are)|why (?:does|do|is|are)|explain|describe|define|tell me about)\b/;
// Talking about Prometheus' own code/features rather than asking to act.
const DEV_DISCUSSION = /\b(?:codebase|source code|src\/|web-ui\/|\.tsx?\b|regression|refactor|pull request|\bpr\b|harness|trigger system|tool categor|prompt build|schema)\b/;
// Product/UX discussion and questions about past actions talk about a surface
// without asking to operate it now ("what would the sign-in flow be",
// "didn't you open it in the browser?").
const SURFACE_DISCUSSION = /\b(?:what would|how would|how should|should (?:we|it|the|prometheus|prom)|the flow|ux|mock ?ups?|the feature|(?:did|didn'?t|did not|have|haven'?t|why did|why didn'?t)\s+(?:you|it|we)\b)/;

const MODEL_NAMES = '(?:opus|haiku|sonnet|claude|gpt(?:-?\\d[\\w.-]*)?|grok(?:\\s?\\d[\\w.]*)?|gemini|luna|sol|astra|terra|o\\d|llama|qwen|deepseek|mistral|kimi|codex)';

interface StrongRule {
  category: ToolCategoryId;
  /** Any match fires the category. */
  patterns: RegExp[];
  /** Any match suppresses it (negation, wrong surface). */
  unless?: RegExp[];
  /** Fire even inside dev/code discussion (explicit, unambiguous wording). */
  allowInDevDiscussion?: boolean;
  /** Skip on product/UX discussion or questions about past actions. */
  skipOnSurfaceDiscussion?: boolean;
}

const RULES: StrongRule[] = [
  {
    category: 'browser_automation',
    patterns: [
      // Navigation to a concrete address.
      /\b(?:open|go to|navigate to|visit|load|browse to|pull up)\s+(?:up\s+)?(?:the\s+)?(?:page\s+|site\s+|url\s+)?(?:https?:\/\/|www\.|localhost\b|127\.0\.0\.1\b|[a-z0-9-]+\.(?:com|org|net|io|dev|app|ai|co|gov|edu|us)\b)/,
      // An explicit browser action ("check it in the browser", "open chrome").
      /\b(?:open|check|test|look|search|find|click|log ?in|sign ?in|fill|verify|play|try)\b[^.!?\n]{0,50}\b(?:in|with|using|via|through)\s+(?:the |my |a |your )?(?:in-app |prometheus |real )?(?:browser|chrome)\b/,
      /\b(?:open|launch|use|using|start|with|via|through)\s+(?:the |my |a |an |your )?(?:(?:real|web|in-app|prometheus|headless|chrome|actual)\s+){0,2}(?:web\s+)?(?:browser|chrome)\b/,
      // Web UI work on a named site/page.
      /\b(?:log ?in|sign ?in|fill (?:out|in)|add to (?:the )?cart|check ?out|submit the form)\b[^.!?\n]{0,60}\b(?:on|at|to|into)\s+(?:the\s+)?(?:website|site|page|web ?page|[a-z0-9-]+\.(?:com|org|net|io|dev|app|ai|co))\b/,
    ],
    unless: [/\b(?:don'?t|do not|never|without|no need to|can'?t|cannot)\s+(?:use|open|using|opening|touch)\s+(?:the |a |my )?(?:web )?(?:browser|chrome)\b/],
    skipOnSurfaceDiscussion: true,
  },
  {
    category: 'desktop_automation',
    patterns: [
      /\b(?:screenshot|capture|screen ?shot)\s+(?:of\s+)?(?:my|the|this)\s+(?:screen|desktop|monitor|display)\b/,
      /\b(?:on|at) (?:my|the) (?:screen|monitor|display)\b/,
      /\bwhat'?s on my (?:screen|monitor|desktop)\b/,
      /\b(?:control|take over|drive)\s+(?:my |the |this )?(?:mouse|keyboard|cursor|computer|pc|desktop)\b/,
      /\b(?:operate|use)\s+(?:a |the |this |that )?(?:windows |native )?desktop (?:app|application)\b/,
      /\b(?:click|type|press|scroll|drag|focus)\b[^.!?\n]{0,60}\b(?:in|on|into)\s+(?:the|that|this)\s+(?:[a-z0-9"'-]+\s+){0,3}window\b/,
      /\bwindow (?:titled|called|named)\b/,
      /\bdesktop automation\b/,
    ],
    unless: [/\b(?:don'?t|do not|never|without|can'?t|cannot)\s+(?:touch|use|control)\s+(?:my |the )?(?:screen|desktop|mouse|pc|computer)\b/, /\bwindow of (?:time|opportunity)\b/],
    skipOnSurfaceDiscussion: true,
  },
  {
    category: 'media_generation',
    patterns: [
      /\b(?:generate|create|make|render|draw|paint|produce|design|imagine)\s+(?:me\s+|us\s+)?(?:an?|some|another|\d+|a few|two|three|four|several)\s+(?:new\s+)?(?:[a-z'-]+\s+){0,3}?(?:image|images|picture|pictures|photo|photos|illustration|illustrations|portrait|wallpaper|video|videos|clip|clips|animation)\b/,
      /\b(?:text|image)[ -]to[ -](?:image|video)\b/,
      /\bmedia_generate\b/,
    ],
    unless: [/\b(?:svg|html|css|canvas|three\.?js|webgl|code|component|scene graph|game|website|web ?page|landing page|screenshot)\b/, /\b(?:plan|planning|brainstorm|ideas? for|prompt ideas)\b/],
  },
  {
    category: 'automation_scheduling',
    patterns: [
      /\b(?:show|list|inspect|check|view)\s+(?:(?:me|my|the|all|our)\s+){0,3}(?:scheduled jobs?|schedules)\b/,
      /\b(?:every|each)\s+(?:day|morning|night|evening|afternoon|weekday|week|month|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b[^.!?\n]{0,40}\b(?:at|around|by)\s+\d/,
      /\b(?:run|post|send|check|do)\b[^.!?\n]{0,40}\b(?:daily|weekly|hourly|monthly|every weekday)\b/,
      /\b(?:schedule (?:a|the|this|that|it)\s+(?:job|task|run|report|check)|scheduled job|recurring (?:job|task|schedule)|cron job)\b/,
      /\b(?:update|change|enable|disable|turn (?:on|off))\s+(?:the\s+)?heartbeat\b/,
    ],
    unless: [/\bwhat (?:is|are) (?:a )?(?:cron|schedule)/],
  },
  {
    category: 'model_management',
    patterns: [
      new RegExp(`\\b(?:switch|change|swap|move)\\s+(?:over\\s+)?(?:the\\s+)?(?:(?:current|main|live|primary|chat)\\s+)?(?:model\\s+)?to\\s+${MODEL_NAMES}\\b`),
      new RegExp(`\\bmake\\s+${MODEL_NAMES}[\\w .-]{0,20}\\s+(?:the\\s+)?(?:current|main|primary|default)\\s+model\\b`),
      /\b(?:set|change)\s+(?:the\s+)?(?:current|main|primary|live)\s+model\b/,
      /\b(?:agent|subagent|team member)s?'?\s+models?\b[^.!?\n]{0,30}\b(?:to|set|change|switch|use)\b/,
    ],
    allowInDevDiscussion: false,
  },
  {
    category: 'agents_and_teams',
    patterns: [
      // Not "spawn a subagent": one-off workers use background_ops, which is core.
      /\b(?:create|start|set up)\s+(?:a\s+|an\s+)?(?:new\s+)?(?:agent team|managed team|standalone (?:sub-?)?agent)\b/,
      /\b(?:message|ask|tell|ping|steer)\s+(?:the\s+)?(?:sub-?agent|team manager|team coordinator)\b/,
      /\b(?:delegate|dispatch|hand)\s+(?:this|it|that|the task)\s+(?:off\s+)?to\s+(?:the\s+|an?\s+)?(?:sub-?agent|agent|team)\b/,
    ],
  },
];

// Deliberately anchored to an instruction, not a mention in a discussion.
const OPERATIONS: Array<[ToolCategoryId, RegExp]> = [
  ['workspace_write', /^(?:run|execute) (?:npm|pnpm|yarn|npx|git|cargo|pytest)\b/],
  ['advanced_memory', /^(?:review|list|show|inspect) (?:my |the )?(?:pending )?memory claims\b|^consolidate (?:my |the )?memories\b/],
  ['media_assets', /^(?:download|analyze|inspect) (?:this |the |my |attached )*(?:photo|image|video|audio|clip|pdf)\b/],
  ['automations', /^(?:open|show|inspect) (?:my |the )?automations? dashboard\b/],
  ['automation_tasks', /^(?:show|list|check|inspect|cancel) (?:my |the |all )*(?:running|background|active|failed) tasks?\b/],
  ['automation_recovery', /^(?:recover|resume|retry) (?:my |the |an? )?(?:interrupted|stalled|stuck) (?:request|run|task)s?\b/],
  ['automation_sessions', /^(?:go through|look through|check|read|review|search|find|summarize|open|show) (?:me )?(?:my |our |the |your )?(?:recent|previous|prior|other|last|older|past|settled|active) (?:[\w-]+ ){0,3}?(?:chats?|conversations?|threads?)\b(?: (?:in|from) [\w-]+)?/],
  ['automation_sessions', /^(?:use|load|activate) (?:the )?(?:prometheus )?thread ops\b|^(?:the )?(?:prometheus )?thread ops tool(?:,? please)?[.!?]*$/],
  ['runtime_admin', /^(?:restart|diagnose|inspect) (?:the )?prometheus (?:gateway|runtime)\b|^(?:collect|create) (?:a |the )?diagnostic packet\b/],
  ['integration_admin', /^(?:list|show|add|configure|remove|inspect) (?:my |the |a |an )?(?:connected )?mcp servers?\b/],
  ['proposal_admin', /^(?:edit|update|revise|create) (?:my |the |a )?pending proposal\b/],
  ['composite_tools', /^(?:show|list|run|inspect|edit) (?:my |the )?saved composites?\b/],
  ['creative_basic', /^(?:open|create|inspect) (?:my |the |a )?creative (?:canvas|project|editor)\b/],
  ['creative_image', /^(?:show|list|merge|inspect|reorder) (?:the |my )?image layers\b/],
  ['creative_video', /^(?:open|use) (?:the )?video editor\b|^(?:trim|split) (?:the |this )?clip (?:at|on|to)\b/],
  ['creative_hyperframes', /^(?:open|render|export|edit|lint) (?:my |the |this )?hyperframes (?:project|clip|composition)\b/],
  ['creative_quality', /^(?:check|inspect|test) (?:my |the |this )?(?:render|video|composition) for (?:text overflow|audio sync|caption timing|overlaps)\b/],
  ['skills', /^(?:audit|update|inspect|repair|validate) (?:my |the |all )*(?:installed|bundled|workspace) skills?\b/],
  ['business', /^(?:list|show|find|update|create) (?:my |the |a )?(?:business entit(?:y|ies)|client records?|vendor records?)\b/],
];

// Explicit wrapper names are unambiguous: "use creative_video_ops", "call
// browser_act". Category ids count too ("load desktop_automation").
const EXPLICIT_NAME = /\b[a-z]+(?:_[a-z0-9]+){1,4}\b/g;

/**
 * Categories the message unambiguously asks to operate, in a stable order,
 * capped at MAX_STRONG_INTENT_CATEGORIES. Never includes a category listed in
 * NEVER_AUTO_LOAD_TOOL_CATEGORIES.
 */
export function detectStrongToolCategoryIntent(input: unknown): ToolCategoryId[] {
  const stripped = stripInjectedMessageBlocks(input);
  // Negated tool-use clauses ("do not call media_generate", "never use the
  // browser") are removed before every matching pass.
  const request = normalize(stripped.text.replace(/^(?:AUDIT+|REVIEW|TASK|REQUEST)[! :]*\r?\n\s*\r?\n/i, ''));
  // A named tool is a local prohibition, not a veto on the rest of the turn.
  const namedToolsResolved = request.replace(/\btool (`?)([a-z]\w*)\b\1/g, (label, _quote, name) =>
    name.includes('_') || TOOL_CATEGORY_IDS.some(id => id === name) || CORE_TOOL_GROUPS.some(group => group.tools.includes(name)) ? name : label);
  if (isExplicitToolSuppression(namedToolsResolved) || /(?:^|[,;.!?\n])[ \t]*no tools\b/.test(request)) return [];
  const text = namedToolsResolved
    // A conjunction on the next line continues the clause, but not across a blank line.
    .replace(/(\S) ?\n ?(?=(?:and|or|nor)\b)/g, '$1 ')
    .replace(/\b(?:don'?t|do not|never|avoid|no need to)\s+(?:open|visit|navigate to|browse to|go to|load|activate|capture|screenshot|take|control|switch|change|schedule|generate|create|make|render|draw|send|post|start|delegate|use|call|run|launch|check|go through|read|list|review|show|restart|edit|download|audit|recover)\b[^,;!?\n]*?(?=\s+(?:but|instead|then)\b|[.](?:\s|$)|[,;!?\n]|$)/g, ' ')
    // The whole negated clause goes, up to punctuation or a contrast word, so
    // "do not call media_generate to generate an image" and "do not use
    // browser_act or media_generate" load nothing, while "..., just open the
    // browser" after a comma is still read.
    .replace(/\b(?:don'?t|do not|never|without|avoid|no need to|stop)\s+(?:use|call|run|using|calling|running|open|opening)\s+(?:the\s+|a\s+|any\s+)?[a-z]+(?:_[a-z0-9]+){1,4}\b[^.,;!?\n]*?(?=\s+(?:but|instead|then)\b|[.,;!?\n]|$)/g, ' ');
  if (!text) return [];

  if (MEANING_QUESTION.test(text)) return [];
  const devDiscussion = DEV_DISCUSSION.test(text);
  const surfaceDiscussion = SURFACE_DISCUSSION.test(text);
  const found: ToolCategoryId[] = [];
  const add = (category: ToolCategoryId | null) => {
    if (!category || !canAutoLoadToolCategory(category) || found.includes(category)) return;
    found.push(category);
  };

  // A category is not a tool. In particular creative_quality would otherwise
  // fall through to the generic creative_* tool classifier. Do not resolve
  // conversational aliases such as "files" or "memory" here.
  let lastCategoryEnd = -1;
  // Consume the instruction lead-in once instead of rescanning every prefix.
  for (const match of text.matchAll(/(?:(?:^|[,;!?\n]|\.\s)[ \t]*(?:(?:please|(?:can|could|would) you|just|then) )*|( and (?:then )?))(load|activate|use)\s+(?:the\s+)?(?:category\s+)?`?([a-z][a-z0-9_]*)\b`?/g)) {
    if (match[1] && match.index !== lastCategoryEnd) continue;
    const id = TOOL_CATEGORY_IDS.find(candidate => candidate === match[3]);
    if (!id || (match[2] === 'use' && !id.includes('_') && !match[0].includes('category '))) continue;
    if (!id.includes('_') && !match[0].includes('category ') && !/^(?:$|[.,;!?\n]| (?:and|then|please)\b)/.test(text.slice(match.index! + match[0].length))) continue;
    lastCategoryEnd = match.index! + match[0].length;
    add(id);
  }

  // Explicit tool/category names win even in dev discussion only when they are
  // phrased as an instruction to use them.
  const instructsToolUse = /\b(?:use|call|run|load|activate|with|via|using)\s+(?:the\s+)?[a-z]+(?:_[a-z0-9]+){1,4}\b/.test(text);
  if (instructsToolUse) {
    for (const match of text.matchAll(EXPLICIT_NAME)) {
      const name = match[0];
      const index = match.index ?? 0;
      const before = text.slice(Math.max(0, index - 24), index);
      if (!/\b(?:use|call|run|load|activate|with|via|using)\s+(?:the\s+)?$/.test(before)) continue;
      // "do not call browser_act", "never use desktop_input"
      if (/\b(?:don'?t|do not|never|without|avoid|no need to|stop)\b[^.!?\n]{0,16}$/.test(text.slice(Math.max(0, index - 40), index))) continue;
      if (!TOOL_CATEGORY_IDS.some(id => id === name)) add(classifyToolFromManifest(name));
    }
  }

  if (!surfaceDiscussion) {
    const command = text.trim().replace(/^[,;.]?\s*(?:(?:can|could|would) you |please |just |but |instead |then ){0,3}/, '');
    for (const [category, pattern] of OPERATIONS) {
      const target = pattern.exec(command)?.[0];
      if (!target) continue;
      if (devDiscussion && (category === 'automation_tasks' || category === 'automation_sessions')) continue;
      if (category === 'automation_sessions' && /\b(?:slack|discord|telegram|whatsapp|gmail|reddit|twitter|email|forum|cpu|worker)\b/.test(target)) continue;
      add(category);
    }
  }
  for (const rule of RULES) {
    if (devDiscussion && rule.allowInDevDiscussion !== true) continue;
    if (surfaceDiscussion && rule.skipOnSurfaceDiscussion) continue;
    if (rule.unless?.some((pattern) => pattern.test(text))) continue;
    if (rule.patterns.some((pattern) => pattern.test(text))) add(rule.category);
  }
  return found.slice(0, MAX_STRONG_INTENT_CATEGORIES);
}
