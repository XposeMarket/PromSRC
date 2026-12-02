import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { appendAuditEntry } from './audit-log';

export type PrometheusQuestionMode = 'single_select' | 'multi_select' | 'text';
export type PrometheusQuestionStatus = 'pending' | 'answered' | 'cancelled' | 'expired';

export interface PrometheusQuestionItem {
  id: string;
  label: string;
  mode: PrometheusQuestionMode;
  options?: string[];
  allowOther?: boolean;
  required?: boolean;
}

export interface PrometheusQuestionAnswer {
  id: string;
  label?: string;
  mode?: PrometheusQuestionMode;
  selected?: string[];
  text?: string;
  other?: string;
}

export interface PrometheusQuestionRecord {
  id: string;
  sessionId: string;
  taskId?: string;
  agentId?: string;
  originType?: 'main_chat' | 'subagent' | 'background_task' | 'scheduled_task' | 'unknown';
  originLabel?: string;
  title: string;
  prompt: string;
  context?: string;
  questions: PrometheusQuestionItem[];
  allowGeneralOther?: boolean;
  createdAt: string;
  status: PrometheusQuestionStatus;
  answers?: PrometheusQuestionAnswer[];
  generalOther?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  expiresAt?: number;
  /** Present when this card asks the user to log in inside the in-app browser. */
  loginHandoff?: PrometheusLoginHandoff;
  /** Set only by the gateway when it creates a card for a kind (never from agent input). */
  kind?: string;
}

export interface PrometheusLoginHandoff {
  site: string;
  url?: string;
  reason?: string;
  /** In-app browser session the agent is using (the chat session id). */
  browserSessionId: string;
}

export interface SubmitPrometheusQuestionInput {
  questionId: string;
  answers?: PrometheusQuestionAnswer[];
  generalOther?: string;
  resolvedBy?: string;
}

export interface SubmitPrometheusQuestionResult {
  success: boolean;
  statusCode: number;
  error?: string;
  question?: PrometheusQuestionRecord;
  resumePrompt?: string;
  requiresChatResume?: boolean;
}

function truncateQuestionValue(value: any, max = 4000): any {
  if (value == null) return value;
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}...` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 60).map((item) => truncateQuestionValue(item, Math.floor(max / 2)));
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [key, item] of Object.entries(value).slice(0, 80)) {
      out[key] = truncateQuestionValue(item, Math.floor(max / 2));
    }
    return out;
  }
  return String(value);
}

function normalizeQuestionMode(value: any): PrometheusQuestionMode {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'multi_select' || raw === 'multiple' || raw === 'multi') return 'multi_select';
  if (raw === 'text' || raw === 'free_text') return 'text';
  return 'single_select';
}

function normalizeOptions(value: any): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const options: string[] = [];
  for (const item of value) {
    const option = String(item || '').trim().slice(0, 160);
    if (!option || seen.has(option.toLowerCase())) continue;
    seen.add(option.toLowerCase());
    options.push(option);
    if (options.length >= 8) break;
  }
  return options;
}

function normalizeQuestionItem(raw: any, index: number): PrometheusQuestionItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const label = String(raw.label || raw.question || raw.prompt || '').trim().slice(0, 320);
  if (!label) return null;
  const mode = normalizeQuestionMode(raw.mode || raw.type || raw.selectionMode);
  const options = mode === 'text' ? [] : normalizeOptions(raw.options || raw.choices);
  return {
    id: String(raw.id || `q${index + 1}`).trim().replace(/[^\w.-]+/g, '_').slice(0, 80) || `q${index + 1}`,
    label,
    mode,
    options,
    allowOther: raw.allowOther !== false && raw.allow_other !== false,
    required: raw.required !== false,
  };
}

export function createPrometheusQuestionPayload(input: {
  sessionId: string;
  taskId?: string;
  agentId?: string;
  originType?: PrometheusQuestionRecord['originType'];
  originLabel?: string;
  questions?: any[];
  ttlMs?: number;
  loginHandoff?: PrometheusLoginHandoff;
}): Omit<PrometheusQuestionRecord, 'id' | 'createdAt' | 'status'> {
  const sessionId = String(input.sessionId || '').trim();
  if (!sessionId) throw new Error('sessionId is required.');
  const questions = (Array.isArray(input.questions) ? input.questions : [])
    .slice(0, 5)
    .map(normalizeQuestionItem)
    .filter(Boolean) as PrometheusQuestionItem[];
  if (!questions.length) throw new Error('At least one question is required.');
  const ttlMs = Math.max(60_000, Math.min(24 * 60 * 60 * 1000, Number(input.ttlMs || 6 * 60 * 60 * 1000)));
  return {
    sessionId,
    taskId: String(input.taskId || '').trim() || undefined,
    agentId: String(input.agentId || '').trim() || undefined,
    originType: input.originType || 'main_chat',
    originLabel: String(input.originLabel || '').trim() || undefined,
    // Card presentation copy is intentionally not part of the question
    // contract. Keep the legacy record fields populated for durable-record
    // compatibility; clients receive only the active question/options data.
    title: 'Prometheus question',
    prompt: '',
    context: undefined,
    questions,
    allowGeneralOther: false,
    expiresAt: Date.now() + ttlMs,
    ...(input.loginHandoff ? { loginHandoff: normalizeLoginHandoff(input.loginHandoff, sessionId) } : {}),
  };
}

function normalizeLoginHandoff(raw: PrometheusLoginHandoff, sessionId: string): PrometheusLoginHandoff {
  const url = String(raw?.url || '').trim().slice(0, 2000);
  return {
    site: String(raw?.site || '').trim().slice(0, 120) || 'this site',
    ...(/^https?:\/\//i.test(url) ? { url } : {}),
    ...(String(raw?.reason || '').trim() ? { reason: String(raw.reason).trim().slice(0, 300) } : {}),
    browserSessionId: String(raw?.browserSessionId || sessionId).trim(),
  };
}

export function serializePrometheusQuestionForClient(record: PrometheusQuestionRecord): Record<string, any> {
  return truncateQuestionValue({
    id: record.id,
    sessionId: record.sessionId,
    sourceSessionId: record.sessionId,
    taskId: record.taskId,
    agentId: record.agentId,
    originType: record.originType,
    originLabel: record.originLabel,
    questions: record.questions,
    createdAt: record.createdAt,
    status: record.status,
    answers: record.answers,
    generalOther: record.generalOther,
    resolvedAt: record.resolvedAt,
    resolvedBy: record.resolvedBy,
    expiresAt: record.expiresAt,
    ...(record.loginHandoff ? { loginHandoff: record.loginHandoff } : {}),
  });
}

function normalizeAnswers(record: PrometheusQuestionRecord, answers: any): PrometheusQuestionAnswer[] {
  const rawAnswers = Array.isArray(answers) ? answers : [];
  const byId = new Map<string, any>();
  for (const item of rawAnswers) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (id) byId.set(id, item);
  }
  return record.questions.map((question) => {
    const raw = byId.get(question.id) || {};
    const selectedRaw = Array.isArray(raw.selected) ? raw.selected : [];
    const allowed = new Set((question.options || []).map((option) => option.toLowerCase()));
    let selected = selectedRaw
      .map((item: any) => String(item || '').trim())
      .filter((item: string) => item && (!allowed.size || allowed.has(item.toLowerCase())));
    if (question.mode === 'single_select') selected = selected.slice(0, 1);
    if (question.mode === 'text') selected = [];
    return {
      id: question.id,
      label: question.label,
      mode: question.mode,
      selected,
      text: String(raw.text || '').trim().slice(0, 2000) || undefined,
      other: question.allowOther ? String(raw.other || '').trim().slice(0, 2000) || undefined : undefined,
    };
  });
}

export class PrometheusQuestionQueue {
  private records: Map<string, PrometheusQuestionRecord> = new Map();
  private callbacks: Map<string, (answers: { answers: PrometheusQuestionAnswer[]; generalOther?: string }) => void> = new Map();
  private cancelCallbacks: Map<string, () => void> = new Map();
  private steerCallbacks: Map<string, (steerMessage: string) => void> = new Map();

  private diskMtimeMs = 0;
  private waiterPoll: NodeJS.Timeout | null = null;

  constructor() {
    this.loadDurableRecords();
  }

  private storePath(): string {
    const root = process.env.PROMETHEUS_DATA_DIR
      || process.env.PROMETHEUS_APP_ROOT
      || path.resolve(__dirname, '..', '..');
    const dir = path.join(root, '.prometheus');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'questions.json');
  }

  private normalizeRawRecord(raw: any): PrometheusQuestionRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    const sessionId = String(raw.sessionId || '').trim();
    if (!id || !sessionId || !Array.isArray(raw.questions)) return null;
    const status = ['pending', 'answered', 'cancelled', 'expired'].includes(raw.status) ? raw.status : 'pending';
    return {
      ...raw,
      id,
      sessionId,
      title: String(raw.title || 'Prometheus question'),
      prompt: String(raw.prompt || ''),
      questions: raw.questions.map(normalizeQuestionItem).filter(Boolean),
      createdAt: String(raw.createdAt || new Date().toISOString()),
      status,
    } as PrometheusQuestionRecord;
  }

  private readDiskRecords(): PrometheusQuestionRecord[] {
    const p = this.storePath();
    if (!fs.existsSync(p)) return [];
    this.diskMtimeMs = fs.statSync(p).mtimeMs;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    const raws = Array.isArray(parsed?.questions) ? parsed.questions : [];
    return raws.map((raw: any) => this.normalizeRawRecord(raw)).filter(Boolean) as PrometheusQuestionRecord[];
  }

  /**
   * questions.json is shared by every gateway process. During a warm restart the
   * draining gateway keeps running turns that can create a card after the
   * replacement booted, and only that process holds the waiter that resumes the
   * turn. Merge what other processes wrote instead of trusting this process's
   * boot snapshot: their new cards become visible/answerable here, and a card
   * resolved elsewhere settles the local waiter.
   */
  syncFromDisk(force = false): void {
    try {
      const p = this.storePath();
      if (!fs.existsSync(p)) return;
      if (!force && fs.statSync(p).mtimeMs === this.diskMtimeMs) return;
      for (const record of this.readDiskRecords()) this.mergeDiskRecord(record);
    } catch (err: any) {
      console.warn('[PrometheusQuestions] Failed to sync questions from disk:', err?.message || err);
    }
  }

  private mergeDiskRecord(record: PrometheusQuestionRecord): void {
    const local = this.records.get(record.id);
    if (!local) {
      this.records.set(record.id, record);
      return;
    }
    if (local.status !== 'pending' || record.status === 'pending') return;
    Object.assign(local, {
      status: record.status,
      answers: record.answers,
      generalOther: record.generalOther,
      resolvedAt: record.resolvedAt,
      resolvedBy: record.resolvedBy,
    });
    const resolveCb = this.callbacks.get(local.id);
    const cancelCb = this.cancelCallbacks.get(local.id);
    this.clearWaiters(local.id);
    if (record.status === 'answered') resolveCb?.({ answers: local.answers || [], generalOther: local.generalOther });
    else cancelCb?.();
  }

  private persistDurableRecords(): void {
    try {
      // Fold in records another gateway process wrote so this write never
      // deletes a card it does not know about.
      try { for (const record of this.readDiskRecords()) this.mergeDiskRecord(record); } catch {}
      const records = [...this.records.values()]
        .filter((record) => record.status === 'pending' || Date.now() - new Date(record.resolvedAt || record.createdAt).getTime() < 24 * 60 * 60 * 1000);
      const p = this.storePath();
      const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ questions: records }, null, 2), 'utf-8');
      fs.renameSync(tmp, p);
      try { this.diskMtimeMs = fs.statSync(p).mtimeMs; } catch {}
    } catch (err: any) {
      console.warn('[PrometheusQuestions] Failed to persist questions:', err?.message || err);
    }
  }

  private loadDurableRecords(): void {
    try {
      const records = this.readDiskRecords();
      // Week-old pending cards have no turn left to resume; they only block
      // session settlement and clutter /api/questions.
      const staleBefore = Date.now() - 7 * 24 * 60 * 60 * 1000;
      for (const record of records) {
        if (record.status === 'pending' && Date.parse(record.createdAt) < staleBefore) {
          record.status = 'expired';
          record.resolvedAt = record.resolvedAt || new Date().toISOString();
          record.resolvedBy = record.resolvedBy || 'stale_sweep';
        }
        this.records.set(record.id, record);
      }
      if (records.length) console.log(`[PrometheusQuestions] Restored ${this.records.size} durable question(s)`);
    } catch (err: any) {
      console.warn('[PrometheusQuestions] Failed to restore questions:', err?.message || err);
    }
  }

  /** While a waiter is installed, notice answers/cancels made by another gateway process. */
  private ensureWaiterPoll(): void {
    if (this.waiterPoll) return;
    this.waiterPoll = setInterval(() => {
      if (!this.callbacks.size && !this.cancelCallbacks.size) {
        if (this.waiterPoll) clearInterval(this.waiterPoll);
        this.waiterPoll = null;
        return;
      }
      this.syncFromDisk();
    }, 2_000);
    this.waiterPoll.unref?.();
  }

  create(partial: Omit<PrometheusQuestionRecord, 'id' | 'createdAt' | 'status'>): PrometheusQuestionRecord {
    const id = crypto.randomUUID();
    const record: PrometheusQuestionRecord = {
      ...partial,
      id,
      createdAt: new Date().toISOString(),
      status: 'pending',
    };
    this.records.set(id, record);
    this.persistDurableRecords();
    console.log(`[PrometheusQuestions] Created question ${id} for session ${record.sessionId}`);
    return record;
  }

  get(id: string): PrometheusQuestionRecord | null {
    const key = String(id || '');
    if (!this.records.has(key)) this.syncFromDisk(true);
    return this.records.get(key) || null;
  }

  listAll(): PrometheusQuestionRecord[] {
    this.syncFromDisk();
    return [...this.records.values()].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  listPending(): PrometheusQuestionRecord[] {
    return this.listAll().filter((record) => record.status === 'pending');
  }

  hasResolveCallback(id: string): boolean {
    return this.callbacks.has(id);
  }

  /**
   * Detach an in-process waiter without resolving or cancelling the durable
   * question.  A foreground turn can be aborted by the owner watchdog or a
   * gateway restart while its question card is still pending.  Leaving the
   * callback installed makes the next answer resolve the dead turn and hides
   * the restart-resume path, so callers must detach it when their owner goes
   * away.
   */
  clearWaiters(id: string): void {
    this.callbacks.delete(id);
    this.cancelCallbacks.delete(id);
    this.steerCallbacks.delete(id);
  }

  onResolve(id: string, callback: (answers: { answers: PrometheusQuestionAnswer[]; generalOther?: string }) => void): void {
    const record = this.records.get(id);
    if (record && record.status === 'answered') {
      callback({ answers: record.answers || [], generalOther: record.generalOther });
      return;
    }
    this.callbacks.set(id, callback);
    this.ensureWaiterPoll();
  }

  onCancel(id: string, callback: () => void): void {
    const record = this.records.get(id);
    if (record && (record.status === 'cancelled' || record.status === 'expired')) {
      callback();
      return;
    }
    if (record?.status === 'pending') {
      this.cancelCallbacks.set(id, callback);
      this.ensureWaiterPoll();
    }
  }

  onSteer(id: string, callback: (steerMessage: string) => void): void {
    this.steerCallbacks.set(id, callback);
  }

  clearSteerCallback(id: string): void {
    this.steerCallbacks.delete(id);
  }

  notifySteer(id: string, steerMessage: string): boolean {
    const cb = this.steerCallbacks.get(id);
    if (!cb) return false;
    this.steerCallbacks.delete(id);
    cb(steerMessage);
    return true;
  }

  submit(id: string, answers: PrometheusQuestionAnswer[], generalOther = '', resolvedBy = 'user'): PrometheusQuestionRecord | null {
    const record = this.records.get(id);
    if (!record || record.status !== 'pending') return null;
    record.status = 'answered';
    record.answers = answers;
    record.generalOther = String(generalOther || '').trim().slice(0, 2000) || undefined;
    record.resolvedAt = new Date().toISOString();
    record.resolvedBy = resolvedBy;

    const cb = this.callbacks.get(id);
    if (cb) {
      cb({ answers: record.answers || [], generalOther: record.generalOther });
      this.callbacks.delete(id);
    }
    this.cancelCallbacks.delete(id);

    try {
      appendAuditEntry({
        sessionId: record.sessionId,
        agentId: record.agentId,
        actionType: 'tool_executed' as any,
        toolName: 'ask_prometheus_questions',
        toolArgs: { questionId: record.id, title: record.title, questions: record.questions },
        policyTier: 'propose',
        approvalStatus: 'auto_allowed' as any,
        resultSummary: `Prometheus question answered by ${resolvedBy}`,
      });
    } catch {}

    this.persistDurableRecords();
    return record;
  }

  cancel(id: string, resolvedBy = 'user'): PrometheusQuestionRecord | null {
    // A draining gateway may have created or settled this card since boot.
    this.syncFromDisk(true);
    const record = this.records.get(id);
    if (!record || record.status !== 'pending') return null;
    record.status = 'cancelled';
    record.resolvedAt = new Date().toISOString();
    record.resolvedBy = resolvedBy;
    const cancelCb = this.cancelCallbacks.get(id);
    this.callbacks.delete(id);
    this.cancelCallbacks.delete(id);
    this.steerCallbacks.delete(id);
    if (cancelCb) cancelCb();
    this.persistDurableRecords();
    return record;
  }
}

// Cards answered by code rather than by a waiting chat turn (in-app browser
// site permissions). A card dispatches to its resolver only when the server-set
// `kind` matches AND its first question id has the registered prefix: an agent
// can pick any id, but never the kind. Their answer runs the resolver, from any
// gateway process (even after a restart), and never queues a chat "resume" prompt.
type QuestionKindResolver = (record: PrometheusQuestionRecord) => void;
const questionKindResolvers = new Map<string, { prefix: string; resolver: QuestionKindResolver }>();
export function registerQuestionKindResolver(kind: string, questionIdPrefix: string, resolver: QuestionKindResolver): void {
  questionKindResolvers.set(String(kind), { prefix: String(questionIdPrefix), resolver });
}
function questionKindResolverFor(record: PrometheusQuestionRecord): QuestionKindResolver | null {
  const kind = String(record?.kind || '');
  const entry = kind ? questionKindResolvers.get(kind) : undefined;
  const qid = String(record?.questions?.[0]?.id || '');
  return entry && entry.prefix && qid.startsWith(entry.prefix) ? entry.resolver : null;
}

let questionQueueInstance: PrometheusQuestionQueue | null = null;

export function getPrometheusQuestionQueue(): PrometheusQuestionQueue {
  if (!questionQueueInstance) questionQueueInstance = new PrometheusQuestionQueue();
  return questionQueueInstance;
}

function hasLiveQuestionSessionOwner(question: PrometheusQuestionRecord): boolean {
  const createdAt = Date.parse(question.createdAt);
  try {
    // Resolve lazily: the runtime registry also consults this queue when a
    // foreground turn is aborted, so a static import would form a cycle.
    const { findLiveRuntime } = require('./live-runtime-registry') as typeof import('./live-runtime-registry');
    return !!findLiveRuntime((runtime) =>
      String(runtime.sessionId || '') === question.sessionId
      && String(runtime.status || 'running') === 'running'
      && !runtime.abortRequestedAt
      && (!Number.isFinite(createdAt) || Number(runtime.startedAt || 0) <= createdAt + 1_000)
      && (runtime.kind === 'main_chat' || runtime.kind === 'main_chat_goal'));
  } catch {
    return false;
  }
}

export function submitPrometheusQuestionResponse(input: SubmitPrometheusQuestionInput): SubmitPrometheusQuestionResult {
  const questionId = String(input.questionId || '').trim();
  const resolvedBy = String(input.resolvedBy || 'user').trim() || 'user';
  if (!questionId) return { success: false, statusCode: 400, error: 'Question id is required' };
  const queue = getPrometheusQuestionQueue();
  const question = queue.get(questionId);
  if (!question) return { success: false, statusCode: 404, error: 'Question not found' };
  if (question.status !== 'pending') return { success: false, statusCode: 409, error: `Question already ${question.status}` };

  const hadLiveWaiter = queue.hasResolveCallback(questionId);
  const answers = normalizeAnswers(question, input.answers || []);
  const missingRequired = question.questions.filter((item) => {
    if (item.required === false) return false;
    const answer = answers.find((candidate) => candidate.id === item.id);
    return !answer
      || (!(answer.selected || []).length && !String(answer.text || '').trim() && !String(answer.other || '').trim());
  });
  if (missingRequired.length) {
    return {
      success: false,
      statusCode: 400,
      error: `Please answer: ${missingRequired.map((item) => item.label).join('; ')}`,
      question,
    };
  }
  const resolved = queue.submit(questionId, answers, input.generalOther, resolvedBy);
  if (!resolved) return { success: false, statusCode: 409, error: 'Question could not be answered' };
  const kindResolver = questionKindResolverFor(resolved);
  if (kindResolver) {
    try { kindResolver(resolved); } catch (err: any) { console.warn('[PrometheusQuestions] card resolver failed:', err?.message || err); }
  }

  let resumePrompt = '';
  // The waiter may register just after a fast mobile answer on an older
  // gateway. Its foreground runtime is still alive, so sending a fallback
  // prompt would queue a second turn behind the original completed answer.
  if (!kindResolver && !hadLiveWaiter && !hasLiveQuestionSessionOwner(resolved)) {
    resumePrompt = [
      `The pending Prometheus question "${resolved.id}" was answered after its original chat turn was interrupted.`,
      `Original question prompt: ${resolved.prompt}`,
      `User answers:\n${JSON.stringify({ answers: resolved.answers || [], generalOther: resolved.generalOther || '' }, null, 2)}`,
      'Continue the interrupted work using these answers. Do not ask the same question again unless the answer is insufficient.',
    ].join('\n');
  }

  try {
    const { broadcastWS } = require('./comms/broadcaster');
    broadcastWS({
      type: 'question_answered',
      sessionId: resolved.sessionId,
      taskId: resolved.taskId,
      questionId: resolved.id,
      question: serializePrometheusQuestionForClient(resolved),
      resumePrompt: resumePrompt || undefined,
      requiresChatResume: !!resumePrompt,
    });
  } catch {}

  return {
    success: true,
    statusCode: 200,
    question: resolved,
    resumePrompt,
    requiresChatResume: !!resumePrompt,
  };
}
