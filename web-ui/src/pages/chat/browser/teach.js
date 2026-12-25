// Browser teach mode: steps, review and verification.
import { showToast } from '../../../utils.js';
import { wsSend } from '../../../ws.js';
import { addProcessEntry } from '../runtime.js';
import { persistActiveChat } from '../session/session-switch.js';
import { getSelectedBrowserElementKey, renderBrowserCanvasSurface } from './surface.js';
import { captureBrowserCanvasControl, getBrowserCanvasControlSessionId, releaseBrowserCanvasControl } from './control.js';
import { getBrowserCanvasPrimarySessionId, getBrowserCanvasState } from './session.js';
import { sendChat } from '../composer/send.js';

const BROWSER_INTERACTION_META = {
  agent: {
    label: 'Agent',
    copy: 'Agent mode leaves the browser fully in Prometheus\' hands while the browser surface follows the active page and tool activity.',
  },
  copilot: {
    label: 'Co-pilot',
    copy: 'Co-pilot mode is the handoff lane. The canvas is ready for browser control state, and we can now hang real page input forwarding on top of it next.',
  },
  teach: {
    label: 'Teach',
    copy: 'Teach mode is where browser learning will live. This surface is now in place for guided DOM capture and reusable browser memory.',
  },
};

export function normalizeBrowserTeachPhase(phase) {
  const value = String(phase || '').trim().toLowerCase();
  if (value === 'recording' || value === 'approval_pending' || value === 'verifying' || value === 'verified') return value;
  return 'idle';
}

function normalizeBrowserTeachRisk(risk) {
  return String(risk || '').trim().toLowerCase() === 'high' ? 'high' : 'none';
}

export function createEmptyBrowserTeachSession() {
  return {
    active: false,
    phase: 'idle',
    startedAt: 0,
    completedAt: 0,
    approvalRequestedAt: 0,
    reviewRequestedAt: 0,
    startUrl: '',
    startTitle: '',
    steps: [],
    pendingStep: null,
    pendingSelectionIntent: null,
    executingStepId: '',
    verification: null,
  };
}

function snapshotBrowserTeachStep(step) {
  if (!step || typeof step !== 'object') return null;
  const selection = step.selection && typeof step.selection === 'object'
    ? {
        selector: String(step.selection.selector || '').trim(),
        tagName: String(step.selection.tagName || '').trim(),
        id: String(step.selection.id || '').trim(),
        text: String(step.selection.text || '').trim(),
        bounds: step.selection.bounds || null,
      }
    : null;
  const input = step.input && typeof step.input === 'object' ? { ...step.input } : {};
  const args = step.args && typeof step.args === 'object' ? { ...step.args } : {};
  return {
    id: String(step.id || '').trim(),
    kind: String(step.kind || '').trim(),
    toolName: String(step.toolName || '').trim(),
    title: String(step.title || '').trim(),
    summary: String(step.summary || '').trim(),
    toolPreview: String(step.toolPreview || '').trim(),
    targetName: String(step.targetName || '').trim(),
    risk: normalizeBrowserTeachRisk(step.risk),
    status: String(step.status || '').trim() || 'recorded',
    createdAt: Number(step.createdAt || 0) || 0,
    executedAt: Number(step.executedAt || 0) || 0,
    pageUrl: String(step.pageUrl || '').trim(),
    pageTitle: String(step.pageTitle || '').trim(),
    resultSummary: String(step.resultSummary || '').trim(),
    selection,
    input,
    args,
  };
}

export function snapshotBrowserTeachSession(session) {
  const teach = session && typeof session === 'object' ? session : createEmptyBrowserTeachSession();
  return {
    active: teach.active === true,
    phase: normalizeBrowserTeachPhase(teach.phase),
    startedAt: Number(teach.startedAt || 0) || 0,
    completedAt: Number(teach.completedAt || 0) || 0,
    approvalRequestedAt: Number(teach.approvalRequestedAt || 0) || 0,
    reviewRequestedAt: Number(teach.reviewRequestedAt || 0) || 0,
    startUrl: String(teach.startUrl || '').trim(),
    startTitle: String(teach.startTitle || '').trim(),
    executingStepId: String(teach.executingStepId || '').trim(),
    steps: Array.isArray(teach.steps)
      ? teach.steps.map((step) => snapshotBrowserTeachStep(step)).filter(Boolean)
      : [],
    pendingStep: snapshotBrowserTeachStep(teach.pendingStep),
    verification: teach.verification && typeof teach.verification === 'object'
      ? {
          status: String(teach.verification.status || '').trim(),
          mode: String(teach.verification.mode || '').trim(),
          boundaryLabel: String(teach.verification.boundaryLabel || '').trim(),
          stopBeforeStep: Number(teach.verification.stopBeforeStep || 0) || 0,
          verifierSessionId: String(teach.verification.verifierSessionId || '').trim(),
          executedCount: Number(teach.verification.executedCount || 0) || 0,
          totalRecordedSteps: Number(teach.verification.totalRecordedSteps || 0) || 0,
          riskyStepIndexes: Array.isArray(teach.verification.riskyStepIndexes)
            ? teach.verification.riskyStepIndexes.map((value) => Number(value || 0) || 0).filter(Boolean)
            : [],
          failedStep: Number(teach.verification.failedStep || 0) || 0,
          failureSummary: String(teach.verification.failureSummary || '').trim(),
          finalUrl: String(teach.verification.finalUrl || '').trim(),
          finalTitle: String(teach.verification.finalTitle || '').trim(),
          startedAt: Number(teach.verification.startedAt || 0) || 0,
          completedAt: Number(teach.verification.completedAt || 0) || 0,
        }
      : null,
  };
}

export function restoreBrowserTeachSessionState(saved) {
  const teach = createEmptyBrowserTeachSession();
  const restored = saved && typeof saved === 'object' ? saved : {};
  teach.active = restored.active === true;
  teach.phase = normalizeBrowserTeachPhase(restored.phase);
  teach.startedAt = Number(restored.startedAt || 0) || 0;
  teach.completedAt = Number(restored.completedAt || 0) || 0;
  teach.approvalRequestedAt = Number(restored.approvalRequestedAt || 0) || 0;
  teach.reviewRequestedAt = Number(restored.reviewRequestedAt || 0) || 0;
  teach.startUrl = String(restored.startUrl || '').trim();
  teach.startTitle = String(restored.startTitle || '').trim();
  teach.executingStepId = String(restored.executingStepId || '').trim();
  teach.steps = Array.isArray(restored.steps)
    ? restored.steps.map((step) => snapshotBrowserTeachStep(step)).filter(Boolean)
    : [];
  teach.pendingStep = snapshotBrowserTeachStep(restored.pendingStep);
  teach.verification = restored.verification && typeof restored.verification === 'object'
    ? {
        status: String(restored.verification.status || '').trim(),
        mode: String(restored.verification.mode || '').trim(),
        boundaryLabel: String(restored.verification.boundaryLabel || '').trim(),
        stopBeforeStep: Number(restored.verification.stopBeforeStep || 0) || 0,
        verifierSessionId: String(restored.verification.verifierSessionId || '').trim(),
        executedCount: Number(restored.verification.executedCount || 0) || 0,
        totalRecordedSteps: Number(restored.verification.totalRecordedSteps || 0) || 0,
        riskyStepIndexes: Array.isArray(restored.verification.riskyStepIndexes)
          ? restored.verification.riskyStepIndexes.map((value) => Number(value || 0) || 0).filter(Boolean)
          : [],
        failedStep: Number(restored.verification.failedStep || 0) || 0,
        failureSummary: String(restored.verification.failureSummary || '').trim(),
        finalUrl: String(restored.verification.finalUrl || '').trim(),
        finalTitle: String(restored.verification.finalTitle || '').trim(),
        startedAt: Number(restored.verification.startedAt || 0) || 0,
        completedAt: Number(restored.verification.completedAt || 0) || 0,
      }
    : null;
  teach.pendingSelectionIntent = null;
  if (!teach.active || teach.phase === 'idle') {
    teach.active = false;
    teach.phase = 'idle';
    teach.executingStepId = '';
    teach.pendingStep = null;
  }
  return teach;
}

export function syncBrowserTeachSessionToBackend() {
  const sessionId = getBrowserCanvasPrimarySessionId();
  if (!sessionId) return;
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  const teach = snapshotBrowserTeachSession(getBrowserTeachSession());
  wsSend({
    type: 'browser:teach:sync',
    sessionId,
    teachSession: teach.active ? teach : { active: false, phase: 'idle' },
  });
}

export function normalizeBrowserInteractionMode(mode) {
  const key = String(mode || '').trim().toLowerCase();
  if (key === 'review') return 'agent';
  return Object.prototype.hasOwnProperty.call(BROWSER_INTERACTION_META, key) ? key : 'agent';
}

export function getBrowserInteractionMeta(mode) {
  return BROWSER_INTERACTION_META[normalizeBrowserInteractionMode(mode)] || BROWSER_INTERACTION_META.agent;
}

export function getBrowserTeachSession(state = getBrowserCanvasState()) {
  if (!state.teachSession || typeof state.teachSession !== 'object') {
    state.teachSession = createEmptyBrowserTeachSession();
  }
  return state.teachSession;
}

export function hasActiveBrowserTeachSession(state = getBrowserCanvasState()) {
  const teach = getBrowserTeachSession(state);
  return teach.active === true && normalizeBrowserTeachPhase(teach.phase) !== 'idle';
}

export function isBrowserTeachRecording(state = getBrowserCanvasState()) {
  const teach = getBrowserTeachSession(state);
  return teach.active === true && normalizeBrowserTeachPhase(teach.phase) === 'recording';
}

export function isBrowserTeachAwaitingApproval(state = getBrowserCanvasState()) {
  const teach = getBrowserTeachSession(state);
  return teach.active === true && normalizeBrowserTeachPhase(teach.phase) === 'approval_pending';
}

export function isBrowserTeachVerified(state = getBrowserCanvasState()) {
  const teach = getBrowserTeachSession(state);
  return teach.active === true && normalizeBrowserTeachPhase(teach.phase) === 'verified' && !!teach.verification;
}

function buildBrowserTeachStepId() {
  return `teach_step_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getBrowserTeachSelectionKey(selection) {
  if (!selection || typeof selection !== 'object') return '';
  return [
    String(selection.selector || '').trim(),
    String(selection.id || '').trim(),
    String(selection.tagName || '').trim(),
    String(selection.text || '').trim().slice(0, 80),
  ].join('|');
}

function cloneBrowserTeachSelection(selection) {
  if (!selection || typeof selection !== 'object') return null;
  return {
    selector: String(selection.selector || '').trim(),
    tagName: String(selection.tagName || '').trim(),
    id: String(selection.id || '').trim(),
    text: String(selection.text || '').trim(),
    bounds: selection.bounds || null,
  };
}

function matchNamedBrowserElementForSelection(selection, state = getBrowserCanvasState()) {
  if (!selection || typeof selection !== 'object') return null;
  const selector = String(selection.selector || '').trim();
  const id = String(selection.id || '').trim();
  const selectionKey = getBrowserTeachSelectionKey(selection);
  const items = Array.isArray(state.namedElements) ? state.namedElements : [];
  return items.find((entry) => {
    const entrySelector = String(entry?.selector || '').trim();
    const entryId = String(entry?.id || '').trim();
    if (selector && entrySelector && selector === entrySelector) return true;
    if (id && entryId && id === entryId) return true;
    return getBrowserTeachSelectionKey(entry) === selectionKey;
  }) || null;
}

function resolveBrowserTeachTargetName(selection, state = getBrowserCanvasState()) {
  const selectedKey = getSelectedBrowserElementKey(selection);
  if (selectedKey && selectedKey === state.elementNameDraftKey) {
    const draft = String(state.elementNameDraft || '').trim();
    if (draft) return draft;
  }
  const matched = matchNamedBrowserElementForSelection(selection, state);
  return String(matched?.name || '').trim();
}

export function summarizeBrowserTeachTarget(selection, state = getBrowserCanvasState()) {
  const targetName = resolveBrowserTeachTargetName(selection, state);
  if (targetName) return targetName;
  const text = String(selection?.text || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 72);
  const id = String(selection?.id || '').trim();
  if (id) return id;
  const tagName = String(selection?.tagName || '').trim();
  return tagName || 'selected element';
}

function classifyBrowserTeachRisk(text) {
  const source = String(text || '').trim().toLowerCase();
  if (!source) return 'none';
  return /\b(post|tweet|send|publish|submit|delete|remove|archive|buy|purchase|checkout|pay|save(?: changes)?|confirm|place order|apply|update settings)\b/i.test(source)
    ? 'high'
    : 'none';
}

function browserTeachStepToolPreview(step) {
  if (!step || typeof step !== 'object') return '';
  const args = step.args && typeof step.args === 'object' ? step.args : {};
  switch (String(step.toolName || '').trim()) {
    case 'browser_click':
      return `browser_click(${JSON.stringify(args)})`;
    case 'browser_fill':
      return `browser_fill(${JSON.stringify(args)})`;
    case 'browser_type':
      return `browser_type(${JSON.stringify(args)})`;
    case 'browser_press_key':
      return `browser_press_key(${JSON.stringify(args)})`;
    case 'browser_scroll':
      return `browser_scroll(${JSON.stringify(args)})`;
    default:
      return `${String(step.toolName || 'browser_step')}(${JSON.stringify(args)})`;
  }
}

export function isEditableBrowserTeachSelection(selection) {
  const tagName = String(selection?.tagName || '').trim().toLowerCase();
  if (tagName === 'input' || tagName === 'textarea' || tagName === 'select') return true;
  const selector = String(selection?.selector || '').trim().toLowerCase();
  return selector.includes('contenteditable');
}

export function createBrowserTeachClickStep(selection, point, state = getBrowserCanvasState()) {
  const clonedSelection = cloneBrowserTeachSelection(selection);
  const targetLabel = summarizeBrowserTeachTarget(clonedSelection, state);
  const targetName = resolveBrowserTeachTargetName(clonedSelection, state);
  const args = targetName
    ? { element: targetName }
    : { selector: String(clonedSelection?.selector || '').trim() };
  const summary = `Click ${targetLabel}`;
  return {
    id: buildBrowserTeachStepId(),
    kind: 'click',
    toolName: 'browser_click',
    title: summary,
    summary,
    toolPreview: browserTeachStepToolPreview({ toolName: 'browser_click', args }),
    targetName,
    risk: classifyBrowserTeachRisk(`${targetLabel} ${clonedSelection?.text || ''}`),
    status: 'pending',
    createdAt: Date.now(),
    executedAt: 0,
    pageUrl: String(state.url || '').trim(),
    pageTitle: String(state.title || '').trim(),
    resultSummary: '',
    selection: clonedSelection,
    input: {
      action: 'click',
      x: Number(point?.x || 0),
      y: Number(point?.y || 0),
      button: 'left',
    },
    args,
  };
}

export function createBrowserTeachTextStep(text, state = getBrowserCanvasState()) {
  const value = String(text || '');
  const selection = cloneBrowserTeachSelection(state.selectedElement);
  const targetLabel = summarizeBrowserTeachTarget(selection, state);
  const targetName = resolveBrowserTeachTargetName(selection, state);
  const toolName = selection ? 'browser_fill' : 'browser_type';
  const args = toolName === 'browser_fill'
    ? (targetName ? { element: targetName, text: value } : { selector: String(selection?.selector || '').trim(), text: value })
    : { text: value };
  const summary = toolName === 'browser_fill'
    ? `Type into ${targetLabel}`
    : `Type "${value.replace(/\s+/g, ' ').trim().slice(0, 48)}"`;
  return {
    id: buildBrowserTeachStepId(),
    kind: toolName === 'browser_fill' ? 'fill' : 'text',
    toolName,
    title: summary,
    summary,
    toolPreview: browserTeachStepToolPreview({ toolName, args }),
    targetName,
    risk: 'none',
    status: 'pending',
    createdAt: Date.now(),
    executedAt: 0,
    pageUrl: String(state.url || '').trim(),
    pageTitle: String(state.title || '').trim(),
    resultSummary: '',
    selection,
    input: {
      action: 'text',
      text: value,
    },
    args,
  };
}

export function createBrowserTeachKeyStep(key, modifiers = {}, state = getBrowserCanvasState()) {
  const comboParts = [
    modifiers.ctrlKey ? 'Control' : '',
    modifiers.altKey ? 'Alt' : '',
    modifiers.metaKey ? 'Meta' : '',
    modifiers.shiftKey ? 'Shift' : '',
    String(key || '').trim(),
  ].filter(Boolean);
  const combo = comboParts.join('+');
  const args = { key: combo };
  const summary = `Press ${combo}`;
  return {
    id: buildBrowserTeachStepId(),
    kind: 'key',
    toolName: 'browser_press_key',
    title: summary,
    summary,
    toolPreview: browserTeachStepToolPreview({ toolName: 'browser_press_key', args }),
    targetName: '',
    risk: classifyBrowserTeachRisk(combo),
    status: 'pending',
    createdAt: Date.now(),
    executedAt: 0,
    pageUrl: String(state.url || '').trim(),
    pageTitle: String(state.title || '').trim(),
    resultSummary: '',
    selection: cloneBrowserTeachSelection(state.selectedElement),
    input: {
      action: 'key',
      key: String(key || '').trim(),
      ctrlKey: modifiers.ctrlKey === true,
      altKey: modifiers.altKey === true,
      metaKey: modifiers.metaKey === true,
      shiftKey: modifiers.shiftKey === true,
    },
    args,
  };
}

export function createBrowserTeachScrollStep(point, deltaX, deltaY, state = getBrowserCanvasState()) {
  const verticalMagnitude = Math.abs(Number(deltaY || 0));
  const horizontalMagnitude = Math.abs(Number(deltaX || 0));
  const direction = verticalMagnitude >= horizontalMagnitude
    ? (Number(deltaY || 0) < 0 ? 'up' : 'down')
    : (Number(deltaX || 0) < 0 ? 'left' : 'right');
  const multiplier = Math.max(1, Math.min(6, Math.round(Math.max(verticalMagnitude, horizontalMagnitude) / 560) || 1));
  const args = {
    direction: direction === 'up' ? 'up' : 'down',
    multiplier,
  };
  const summary = direction === 'up' || direction === 'down'
    ? `Scroll ${direction}`
    : `Scroll ${direction === 'left' ? 'left' : 'right'}`;
  return {
    id: buildBrowserTeachStepId(),
    kind: 'scroll',
    toolName: 'browser_scroll',
    title: summary,
    summary,
    toolPreview: browserTeachStepToolPreview({ toolName: 'browser_scroll', args }),
    targetName: '',
    risk: 'none',
    status: 'pending',
    createdAt: Date.now(),
    executedAt: 0,
    pageUrl: String(state.url || '').trim(),
    pageTitle: String(state.title || '').trim(),
    resultSummary: '',
    selection: cloneBrowserTeachSelection(state.selectedElement),
    input: {
      action: 'wheel',
      x: Number(point?.x || 0),
      y: Number(point?.y || 0),
      deltaX: Number(deltaX || 0),
      deltaY: Number(deltaY || 0),
    },
    args,
  };
}

export function refreshBrowserTeachStepMetadata(step, state = getBrowserCanvasState()) {
  if (!step || typeof step !== 'object') return step;
  const next = { ...step };
  if (next.selection) {
    next.selection = cloneBrowserTeachSelection(next.selection);
  }
  if (next.kind === 'click' && next.selection) {
    const targetLabel = summarizeBrowserTeachTarget(next.selection, state);
    next.targetName = resolveBrowserTeachTargetName(next.selection, state);
    next.args = next.targetName ? { element: next.targetName } : { selector: String(next.selection.selector || '').trim() };
    next.summary = `Click ${targetLabel}`;
    next.title = next.summary;
    next.risk = classifyBrowserTeachRisk(`${targetLabel} ${next.selection.text || ''}`);
  } else if ((next.kind === 'fill' || next.kind === 'text') && next.input?.text != null) {
    const text = String(next.input.text || '');
    if (next.selection) {
      const targetLabel = summarizeBrowserTeachTarget(next.selection, state);
      next.targetName = resolveBrowserTeachTargetName(next.selection, state);
      next.toolName = 'browser_fill';
      next.args = next.targetName ? { element: next.targetName, text } : { selector: String(next.selection.selector || '').trim(), text };
      next.summary = `Type into ${targetLabel}`;
    } else {
      next.toolName = 'browser_type';
      next.args = { text };
      next.summary = `Type "${text.replace(/\s+/g, ' ').trim().slice(0, 48)}"`;
    }
    next.title = next.summary;
    next.risk = 'none';
  } else if (next.kind === 'scroll') {
    const deltaX = Number(next.input?.deltaX || 0);
    const deltaY = Number(next.input?.deltaY || 0);
    const rebuilt = createBrowserTeachScrollStep({ x: next.input?.x, y: next.input?.y }, deltaX, deltaY, state);
    next.summary = rebuilt.summary;
    next.title = rebuilt.title;
    next.args = rebuilt.args;
  } else if (next.kind === 'key') {
    next.summary = next.title || next.summary || 'Press key';
  }
  next.toolPreview = browserTeachStepToolPreview(next);
  return next;
}

export function syncPendingBrowserTeachStepFromDraft(state = getBrowserCanvasState()) {
  const teach = getBrowserTeachSession(state);
  if (!teach.pendingStep || !teach.pendingStep.selection) return;
  const pendingKey = getBrowserTeachSelectionKey(teach.pendingStep.selection);
  const selectedKey = getSelectedBrowserElementKey(state.selectedElement);
  if (!pendingKey || !selectedKey || pendingKey !== selectedKey) return;
  teach.pendingStep = refreshBrowserTeachStepMetadata(teach.pendingStep, state);
}

export function upsertPendingBrowserTeachStep(step, options = {}) {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!isBrowserTeachRecording(state)) return false;
  const nextStep = refreshBrowserTeachStepMetadata(step, state);
  const existing = teach.pendingStep && typeof teach.pendingStep === 'object' ? { ...teach.pendingStep } : null;
  if (existing && options.merge !== true) {
    showToast('Continue or discard the current teach step first.', 'info');
    return false;
  }
  if (existing && options.merge === true && existing.kind === nextStep.kind) {
    if ((existing.kind === 'fill' || existing.kind === 'text') && nextStep.input?.text != null) {
      existing.input = { ...existing.input, text: `${String(existing.input?.text || '')}${String(nextStep.input.text || '')}` };
      teach.pendingStep = refreshBrowserTeachStepMetadata(existing, state);
    } else if (existing.kind === 'scroll') {
      existing.input = {
        ...existing.input,
        x: Number(nextStep.input?.x || existing.input?.x || 0),
        y: Number(nextStep.input?.y || existing.input?.y || 0),
        deltaX: Number(existing.input?.deltaX || 0) + Number(nextStep.input?.deltaX || 0),
        deltaY: Number(existing.input?.deltaY || 0) + Number(nextStep.input?.deltaY || 0),
      };
      teach.pendingStep = refreshBrowserTeachStepMetadata(existing, state);
    } else {
      showToast('Continue or discard the current teach step first.', 'info');
      return false;
    }
  } else {
    teach.pendingStep = nextStep;
  }
  state.statusLabel = 'Review the pending teach step, rename anything you want, then continue.';
  renderBrowserCanvasSurface();
  persistActiveChat();
  return true;
}

function discardBrowserTeachPendingStep(options = {}) {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  teach.pendingStep = null;
  teach.pendingSelectionIntent = null;
  state.selectionPending = false;
  if (options.clearSelection === true) {
    state.selectedElement = null;
    state.elementNameDraft = '';
    state.elementNameDraftKey = '';
  }
  state.statusLabel = isBrowserTeachRecording(state)
    ? 'Teach mode is recording. Inspect the next step when you are ready.'
    : (state.statusLabel || 'Browser idle');
  renderBrowserCanvasSurface();
  persistActiveChat();
}

export function markBrowserTeachExecutionError(errorText) {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  const executingId = String(teach.executingStepId || '').trim();
  if (!executingId) return;
  teach.steps = Array.isArray(teach.steps)
    ? teach.steps.map((step) => {
        if (String(step?.id || '').trim() !== executingId) return step;
        return {
          ...step,
          status: 'error',
          resultSummary: String(errorText || 'Teach step failed.').trim(),
        };
      })
    : [];
  teach.executingStepId = '';
  state.statusLabel = String(errorText || 'Teach step failed.').trim() || 'Teach step failed.';
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
}

export function finalizeBrowserTeachExecution(msg) {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  const executingId = String(teach.executingStepId || '').trim();
  if (!executingId) return;
  const timestamp = Number(msg?.timestamp || Date.now()) || Date.now();
  teach.steps = Array.isArray(teach.steps)
    ? teach.steps.map((step) => {
        if (String(step?.id || '').trim() !== executingId) return step;
        return {
          ...step,
          status: 'recorded',
          executedAt: timestamp,
          resultSummary: String(msg?.userAction?.summary || '').trim(),
          pageUrl: String(msg?.url || step?.pageUrl || '').trim(),
          pageTitle: String(msg?.title || step?.pageTitle || '').trim(),
        };
      })
    : [];
  teach.executingStepId = '';
  state.statusLabel = 'Teach step recorded.';
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
}

function continueBrowserTeachPendingStep() {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!isBrowserTeachRecording(state)) {
    showToast('Start a Teach session first.', 'info');
    return;
  }
  if (teach.executingStepId) {
    showToast('A teach step is still running. Give it a moment.', 'info');
    return;
  }
  if (!teach.pendingStep) {
    showToast('Stage a teach step first.', 'info');
    return;
  }
  const sessionId = getBrowserCanvasControlSessionId();
  if (!sessionId) {
    showToast('No active browser session is linked to this chat yet.', 'info');
    return;
  }
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
    showToast('Browser connection is reconnecting. Try again in a second.', 'info');
    return;
  }
  const finalizedStep = refreshBrowserTeachStepMetadata(teach.pendingStep, state);
  const executionPayload = finalizedStep.input && typeof finalizedStep.input === 'object'
    ? { ...finalizedStep.input }
    : null;
  if (!executionPayload?.action) {
    showToast('This teach step is missing its browser action payload.', 'error');
    return;
  }
  teach.executingStepId = String(finalizedStep.id || '').trim();
  teach.steps = [...(Array.isArray(teach.steps) ? teach.steps : []), {
    ...finalizedStep,
    status: 'executing',
  }];
  teach.pendingStep = null;
  teach.pendingSelectionIntent = null;
  state.selectionPending = false;
  state.statusLabel = `Running teach step: ${finalizedStep.summary || finalizedStep.title || finalizedStep.toolName || 'browser step'}`;
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
  addProcessEntry('info', `Teach: executing ${finalizedStep.summary || finalizedStep.toolName || 'browser step'}.`);
  wsSend({
    type: 'browser:input',
    sessionId,
    ...executionPayload,
  });
}

function removeBrowserTeachStep(stepId) {
  const teach = getBrowserTeachSession();
  const targetId = String(stepId || '').trim();
  if (!targetId) return;
  teach.steps = Array.isArray(teach.steps)
    ? teach.steps.filter((step) => String(step?.id || '').trim() !== targetId)
    : [];
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
}

function startBrowserTeachSession(options = {}) {
  const state = getBrowserCanvasState();
  if (!state.active || !String(state.url || '').trim()) {
    showToast('Open a live browser session first, then start Teach mode.', 'info');
    return;
  }
  const teach = getBrowserTeachSession(state);
  const shouldPreserveSteps = options.resume === true || normalizeBrowserTeachPhase(teach.phase) === 'approval_pending';
  const preserveSteps = shouldPreserveSteps && Array.isArray(teach.steps) ? teach.steps.slice() : [];
  state.interactionMode = 'teach';
  Object.assign(teach, createEmptyBrowserTeachSession(), {
    active: true,
    phase: 'recording',
    startedAt: Date.now(),
    startUrl: String(state.url || '').trim(),
    startTitle: String(state.title || '').trim(),
    steps: preserveSteps,
  });
  captureBrowserCanvasControl('Teach mode is recording workflow steps.');
  state.statusLabel = 'Teach mode started. Click the browser to stage the first step.';
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
  addProcessEntry('info', `Teach: recording started from ${teach.startTitle || teach.startUrl || 'the current page'}.`);
}

function cancelBrowserTeachSession() {
  const state = getBrowserCanvasState();
  state.teachSession = createEmptyBrowserTeachSession();
  state.selectionPending = false;
  state.statusLabel = 'Teach mode reset.';
  releaseBrowserCanvasControl({
    reason: 'Teach mode ended.',
    statusLabel: 'Teach mode reset.',
    render: false,
  });
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
  addProcessEntry('info', 'Teach: session cleared.');
}

function buildBrowserTeachReviewPrompt() {
  return 'Teach mode recording complete. Review the captured workflow, summarize what it appears to do, call out any risky steps, and ask whether you should run the full verification or stop before a specific step. Do not run any browser tools yet.';
}

function completeBrowserTeachSession() {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!isBrowserTeachRecording(state)) {
    showToast('Start a Teach session before completing it.', 'info');
    return;
  }
  if (teach.pendingStep) {
    showToast('Continue or discard the pending teach step before completing the workflow.', 'info');
    return;
  }
  if (teach.executingStepId) {
    showToast('A teach step is still running. Give it a moment.', 'info');
    return;
  }
  if (!Array.isArray(teach.steps) || !teach.steps.length) {
    showToast('Record at least one teach step first.', 'info');
    return;
  }
  teach.phase = 'approval_pending';
  teach.completedAt = Date.now();
  teach.approvalRequestedAt = teach.completedAt;
  teach.reviewRequestedAt = teach.completedAt;
  state.statusLabel = 'Teach workflow recorded. Asking Prometheus to review it.';
  releaseBrowserCanvasControl({
    reason: 'Teach recording complete. Waiting for verification approval.',
    statusLabel: 'Teach workflow recorded. Waiting for verification approval.',
    render: false,
  });
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
  addProcessEntry('info', 'Teach: sent the recorded workflow to Prometheus for review.');
  sendChat(buildBrowserTeachReviewPrompt());
}

function parseBrowserTeachVerificationApproval(message) {
  const source = String(message || '').trim();
  if (!source) return { approved: false, mode: 'full', stopBeforeStep: 0 };
  const text = source.toLowerCase();
  if (/\b(don't run|do not run|hold off|wait on verification|not yet|skip verification)\b/i.test(text)) {
    return { approved: false, mode: 'full', stopBeforeStep: 0 };
  }
  const stopStepMatch = text.match(/\bstop(?:ping)?\s+before\s+step\s+(\d+)\b/i);
  if (stopStepMatch) {
    return {
      approved: true,
      mode: 'step',
      stopBeforeStep: Math.max(1, Number(stopStepMatch[1] || 0) || 0),
    };
  }
  if (/\b(stop(?:ping)?\s+before\s+(?:the\s+)?(?:last|final)\s+(?:risky\s+)?step|stop before final action|safe verification|run safe)\b/i.test(text)) {
    return { approved: true, mode: 'safe', stopBeforeStep: 0 };
  }
  if (/\b(run\s+(?:the\s+)?full(?:\s+test)?|full verification|run it|go ahead|proceed|verify it|test it)\b/i.test(text)) {
    return { approved: true, mode: 'full', stopBeforeStep: 0 };
  }
  return { approved: false, mode: 'full', stopBeforeStep: 0 };
}

function requestBrowserTeachVerification(mode = 'full', stopBeforeStep = 0) {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!isBrowserTeachAwaitingApproval(state)) {
    showToast('Record and complete a Teach workflow first.', 'info');
    return;
  }
  let message = '';
  let statusLabel = '';
  if (mode === 'safe') {
    message = 'Teach mode verification approved. Run the verification now, but stop before the final risky step. Use browser_teach_verify, then explain what you actually replayed, what worked, what needed adjustment, and what you think this workflow is for. Ask me to confirm that understanding before creating anything.';
    statusLabel = 'Teach verification requested: stop before the final risky step.';
  } else if (mode === 'step') {
    const targetStep = Math.max(1, Number(stopBeforeStep || 0) || 0);
    if (!targetStep) {
      showToast('Pick a step number to stop before.', 'info');
      return;
    }
    message = `Teach mode verification approved. Run the verification now, but stop before step ${targetStep}. Use browser_teach_verify with that boundary, then explain what you actually replayed, what worked, what needed adjustment, and what you think this workflow is for. Ask me to confirm that understanding before creating anything.`;
    statusLabel = `Teach verification requested: stop before step ${targetStep}.`;
  } else {
    message = 'Teach mode verification approved. Run the full verification now using browser_teach_verify, then explain what you actually replayed, what worked, what needed adjustment, and what you think this workflow is for. Ask me to confirm that understanding before creating anything.';
    statusLabel = 'Teach verification requested: full replay.';
  }
  state.statusLabel = statusLabel;
  renderBrowserCanvasSurface();
  persistActiveChat();
  addProcessEntry('info', statusLabel);
  sendChat(message);
}

function requestBrowserTeachVerificationFromInput() {
  const input = document.getElementById('browser-canvas-teach-stop-step-input');
  const stepValue = Math.max(1, Number(input?.value || 0) || 0);
  if (input) input.value = stepValue ? String(stepValue) : '';
  requestBrowserTeachVerification('step', stepValue);
}

function saveSelectedBrowserMemory(kind = 'element') {
  const state = getBrowserCanvasState();
  const selected = state.selectedElement;
  const rawName = String(state.elementNameDraft || '').trim();
  const normalizedKind = String(kind || '').trim().toLowerCase() === 'item_root' ? 'item_root' : 'element';
  const label = normalizedKind === 'item_root' ? 'item root' : 'element';
  if (!selected) {
    showToast('Select a browser element first.', 'info');
    return;
  }
  if (!rawName) {
    showToast(`Give the ${label} a name first.`, 'info');
    return;
  }
  const sessionId = getBrowserCanvasPrimarySessionId();
  if (!sessionId) {
    showToast('No active browser session is linked to this chat yet.', 'info');
    return;
  }
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
    showToast('Browser memory is reconnecting. Try again in a second.', 'info');
    return;
  }
  state.statusLabel = `Saving "${rawName}" as a browser ${label}...`;
  renderBrowserCanvasSurface();
  wsSend({
    type: 'browser:element:save',
    sessionId,
    kind: normalizedKind,
    name: rawName,
    selection: {
      selector: String(selected.selector || '').trim(),
      tagName: String(selected.tagName || '').trim(),
      id: String(selected.id || '').trim(),
      text: String(selected.text || '').trim(),
      url: String(state.url || '').trim(),
    },
  });
}

function saveNamedBrowserElement() {
  saveSelectedBrowserMemory('element');
}

function saveNamedBrowserItemRoot() {
  saveSelectedBrowserMemory('item_root');
}

export function buildBrowserTeachCallerContext(latestMessage = '') {
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!teach.active || normalizeBrowserTeachPhase(teach.phase) === 'idle') return '';
  const steps = Array.isArray(teach.steps) ? teach.steps : [];
  const pending = teach.pendingStep && typeof teach.pendingStep === 'object' ? teach.pendingStep : null;
  const verification = teach.verification && typeof teach.verification === 'object' ? teach.verification : null;
  const verificationApproval = parseBrowserTeachVerificationApproval(latestMessage);
  const riskySteps = steps
    .map((step, idx) => ({ step, index: idx + 1 }))
    .filter(({ step }) => normalizeBrowserTeachRisk(step?.risk) === 'high');
  return [
    '[TEACH_SESSION]',
    'Teach mode is active. Your job is to help the user capture, verify, and package a reusable browser workflow.',
    `phase: ${normalizeBrowserTeachPhase(teach.phase)}`,
    `start_url: ${teach.startUrl || state.url || '(unknown)'}`,
    teach.startTitle ? `start_title: ${teach.startTitle}` : '',
    `recorded_steps: ${steps.length}`,
    riskySteps.length ? `risky_steps: ${riskySteps.map(({ index }) => index).join(', ')}` : 'risky_steps: none',
    pending ? `pending_step: ${pending.toolPreview || pending.summary || pending.toolName}` : '',
    normalizeBrowserTeachPhase(teach.phase) === 'approval_pending'
      ? (verificationApproval.approved
          ? 'The user has now approved Teach verification. Call browser_teach_verify with the approved boundary before you summarize the results.'
          : 'The user has completed recording. Do NOT execute browser tools yet. First summarize the workflow, explain the risky steps, and ask whether to run the full verification or stop before a specific step.')
      : 'While recording, stay focused on cleaning up the workflow, naming elements, and making the final replay reliable.',
    verificationApproval.approved ? `verification_approval: ${verificationApproval.mode}` : '',
    verificationApproval.approved && verificationApproval.stopBeforeStep > 0 ? `verification_stop_before_step: ${verificationApproval.stopBeforeStep}` : '',
    'If the user explicitly approves verification in their latest message, use browser_teach_verify to replay the workflow from the recorded start_url and then explain what happened step by step.',
    verification
      ? [
          '[TEACH_VERIFICATION_RESULT]',
          `status: ${verification.status || 'unknown'}`,
          `boundary: ${verification.boundaryLabel || 'unknown'}`,
          `executed_steps: ${Number(verification.executedCount || 0)} / ${Number(verification.totalRecordedSteps || 0)}`,
          verification.stopBeforeStep > 0 ? `stopped_before_step: ${verification.stopBeforeStep}` : '',
          verification.failedStep > 0 ? `failed_step: ${verification.failedStep}` : '',
          verification.failureSummary ? `failure_summary: ${verification.failureSummary}` : '',
          verification.finalTitle ? `final_title: ${verification.finalTitle}` : '',
          verification.finalUrl ? `final_url: ${verification.finalUrl}` : '',
          Array.isArray(verification.riskyStepIndexes) && verification.riskyStepIndexes.length
            ? `recorded_risky_steps: ${verification.riskyStepIndexes.join(', ')}`
            : 'recorded_risky_steps: none',
        ].filter(Boolean).join('\n')
      : '',
    verification
      ? 'After verification, summarize what actually happened, infer the likely workflow goal, ask the user whether that understanding is correct, and recommend composite, skill, both, or neither. Do not create anything unless the user explicitly asks you to.'
      : 'After verification, explain what worked, what needed adjustment, and recommend the next packaging option, but do not create anything unless the user explicitly asks you to.',
    verification
      ? 'Write the post-verification reply from the verifier evidence, not from a canned template. Reference the actual steps, failures, recoveries, and final page when you explain what you learned.'
      : '',
    steps.length
      ? `steps:\n${steps.map((step, idx) => {
          const status = String(step?.status || 'recorded').trim().toLowerCase();
          const risk = normalizeBrowserTeachRisk(step?.risk);
          const statusSuffix = status && status !== 'recorded' ? ` [status=${status}]` : '';
          const riskSuffix = risk === 'high' ? ' [risk=high]' : '';
          return `${idx + 1}. ${String(step?.toolPreview || step?.summary || step?.toolName || 'browser step').trim()}${statusSuffix}${riskSuffix}`;
        }).join('\n')}`
      : '',
  ].filter(Boolean).join('\n');
}
window.startBrowserTeachSession = startBrowserTeachSession;
window.completeBrowserTeachSession = completeBrowserTeachSession;
window.cancelBrowserTeachSession = cancelBrowserTeachSession;
window.continueBrowserTeachPendingStep = continueBrowserTeachPendingStep;
window.requestBrowserTeachVerification = requestBrowserTeachVerification;
window.requestBrowserTeachVerificationFromInput = requestBrowserTeachVerificationFromInput;
window.discardBrowserTeachPendingStep = discardBrowserTeachPendingStep;
window.removeBrowserTeachStep = removeBrowserTeachStep;
window.saveNamedBrowserElement = saveNamedBrowserElement;
window.saveNamedBrowserItemRoot = saveNamedBrowserItemRoot;
