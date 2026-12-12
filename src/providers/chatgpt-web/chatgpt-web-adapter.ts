/**
 * chatgpt-web-adapter.ts
 *
 * Runs the "chatgpt" model of the openai_codex provider against ChatGPT's own
 * web backend, reusing the Codex OAuth session (no second login).
 *
 * Prometheus tools are NOT passed as function definitions: the ChatGPT
 * conversation endpoint does not accept them. Instead, when the Prometheus
 * MCP bridge is registered as a ChatGPT dev-mode connector, it is attached to
 * each message via selected_mcp_sources and ChatGPT calls Prometheus tools
 * itself. Every tool ChatGPT runs (its own web search / python / connectors,
 * including the Prometheus bridge) is surfaced as a normal tool_call_start /
 * tool_call_done model event, so the chat UI renders it like any other tool.
 */

import crypto from 'crypto';
import fs from 'fs';
import type { ChatMessage, ChatOptions, ChatResult, ModelStreamEvent } from '../LLMProvider';
import { contentToString, stripCacheMarker } from '../content-utils';
import path from 'path';
import { startConversation, hideConversation, uploadChatGPTWebImage, extractSandboxPaths, downloadChatGPTSandboxFile, fetchConversation, extractLatestAnswer, isTransientChatGPTWebError, ChatGPTWebError, type ChatGPTWebCredentials, type ChatGPTWebUploadedImage } from './chatgpt-web-client';
import { ChatGPTWebStreamParser, applyContentReferences, type ChatGPTWebStreamEvent } from './chatgpt-web-stream';
import { resolveChatGPTWebMode, CHATGPT_WEB_MODEL } from './chatgpt-web-models';

/** Hard ceiling for one ChatGPT turn (all bridge tool rounds run inside it). */
const REQUEST_TIMEOUT_MS = 45 * 60_000;
const IDLE_TIMEOUT_MS = 4 * 60_000;
/** While one of our own bridge tools runs, ChatGPT legitimately sends nothing. */
const BRIDGE_TOOL_IDLE_TIMEOUT_MS = 20 * 60_000;
/** After a dropped/timed-out stream, how long to poll the saved conversation for the answer. */
const RECOVERY_WINDOW_MS = 8 * 60_000;
const RECOVERY_POLL_MS = 4_000;
/** Raw SSE kept in memory per turn so a bad parse can be saved for diagnosis. */
const TRACE_RING_CHARS = 3_000_000;
const TRACE_KEEP_FILES = 8;

function normalizeForCompare(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}
/** ChatGPT caps a single message; keep the system block well under it. */
const MAX_SYSTEM_CHARS = 60_000;
const MAX_MESSAGE_CHARS = 40_000;

export interface ChatGPTWebBridgeSource {
  id: string;
  name: string;
  /** Link id; ChatGPT addresses connector tools as /<name>/<linkId>/<tool>. */
  linkId?: string;
}

export interface ChatGPTWebAdapterDeps {
  getCredentials: () => Promise<ChatGPTWebCredentials>;
  /** Registered dev-mode connector for the Prometheus MCP bridge, if any. */
  getBridgeSource?: (sessionHint?: string) => Promise<ChatGPTWebBridgeSource | null>;
  temporaryChats?: () => boolean;
  providerId?: string;
  /** Called once ChatGPT names the conversation (routes bridge tool calls to this turn). */
  onConversationId?: (conversationId: string) => void;
  /**
   * Persist a file ChatGPT wrote to its own sandbox (/mnt/data). Returns the
   * workspace-relative path it was saved to. Without this, `sandbox:` links in
   * answers point at nothing outside chatgpt.com (2026-09-26 game report).
   */
  saveSandboxFile?: (conversationId: string, fileName: string, data: Buffer) => Promise<string>;
  /** Workspace path of a sandbox file with this name saved in the last few minutes, if any. */
  findRecentSandboxFile?: (fileName: string) => Promise<string | null>;
  /** Directory for raw stream traces saved when the stream and the saved conversation disagree. */
  traceDir?: string;
}

/** ChatGPT's file service rejects very large images; the web client caps near 20 MB. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 10;

/** Decode data: URLs (and local file paths) from image_url parts of one message. */
export function extractImageParts(content: unknown): Array<{ data: Buffer; mimeType: string; name: string }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ data: Buffer; mimeType: string; name: string }> = [];
  for (const part of content as any[]) {
    if (part?.type !== 'image_url') continue;
    const url = String(part?.image_url?.url || '');
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    let data: Buffer | null = null;
    let mimeType = 'image/png';
    if (m) {
      mimeType = m[1];
      data = Buffer.from(m[2], 'base64');
    } else if (url && !/^https?:/i.test(url)) {
      try { data = fs.readFileSync(url.replace(/^file:\/\//, '')); } catch { data = null; }
    }
    if (!data || !data.length) continue;
    const ext = (mimeType.split('/')[1] || 'png').replace('jpeg', 'jpg');
    out.push({ data, mimeType, name: `image_${out.length + 1}.${ext}` });
    if (out.length >= MAX_IMAGES_PER_MESSAGE) break;
  }
  return out;
}

/**
 * Was this connector call addressed to the Prometheus bridge? ChatGPT's call
 * path can carry the display name, the asdk_app id or only the link id, so
 * match any of them (a name-only check missed live calls and every bridge
 * tool rendered twice, 2026-10-07).
 */
export function isBridgeCall(bridge: ChatGPTWebBridgeSource | null | undefined, call: { connector?: string; segments?: string[] } | undefined): boolean {
  if (!bridge || !call) return false;
  const keys = new Set([bridge.name, bridge.id, bridge.linkId].filter(Boolean).map((v) => String(v).toLowerCase()));
  const segs = [call.connector, ...(call.segments || [])].filter(Boolean).map((v) => String(v).toLowerCase());
  return segs.some((s) => keys.has(s));
}

function textOf(content: unknown): string {
  return stripCacheMarker(contentToString(content as any)).trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.floor(max * 0.35))}\n\n[... ${text.length - max} characters omitted ...]\n\n${text.slice(-Math.floor(max * 0.65))}`;
}

/**
 * Convert the Prometheus transcript into ChatGPT messages. The system prompt
 * becomes a hidden system message (verified: the backend honors it). Tool
 * turns from earlier providers are folded into readable assistant notes, since
 * ChatGPT has no function-call message type on this endpoint.
 */
export function buildChatGPTWebMessages(messages: ChatMessage[], bridge: boolean | ChatGPTWebBridgeSource | null) {
  const bridgeAvailable = !!bridge;
  const toolPath = bridge && typeof bridge === 'object' && bridge.linkId ? `/${bridge.name}/${bridge.linkId}/<tool_name>` : '';
  const out: Array<{ id: string; author: { role: string }; content: any; metadata: Record<string, unknown> }> = [];
  const push = (role: 'system' | 'user' | 'assistant', text: string, metadata: Record<string, unknown> = {}) => {
    const value = String(text || '').trim();
    if (!value) return;
    const previous = out[out.length - 1];
    // Merge consecutive same-role turns; ChatGPT expects alternation.
    if (previous && previous.author.role === role && role !== 'system') {
      previous.content.parts[0] = `${previous.content.parts[0]}\n\n${value}`;
      return;
    }
    out.push({ id: crypto.randomUUID(), author: { role }, content: { content_type: 'text', parts: [value] }, metadata });
  };

  const systemText = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).filter(Boolean).join('\n\n');
  const bridgeNote = bridgeAvailable
    ? [
      '[PROMETHEUS BRIDGE]',
      'You are running inside Prometheus through the ChatGPT backend. The "Prometheus" connector (app) is attached and connected in this chat: it exposes the Prometheus tools named in the instructions above and runs them on the user\'s own computer (files, shell, browser, memory, notes).',
      `Call them with api_tool.call_tool${toolPath ? ` using path "${toolPath}"` : ''} and the tool\'s JSON arguments. They are available right now: never say the connector or a tool is unavailable without calling it first. Prefer calling a tool over guessing.`,
      'Every Prometheus tool category is already loaded for you (files, terminal, git, GitHub via connector_github including merge_pr, browser, desktop, media, agents). Do not call request_tool_category; just call the tool. A merge, post or delete may pause for the user\'s approval inside Prometheus: that is expected, so call it and report what came back.',
      'Where work goes: deliverables the user asked for (apps, games, documents, code, projects) belong on the user\'s computer. Write them with workspace_edit (action "write", create_dirs true) into the workspace, e.g. games/<name>/index.html, never only in your python sandbox. Your own native tools (python, web search, image generation) stay available for research, computation and charts. If you do produce a file in your sandbox, link it as sandbox:/mnt/data/<name>; Prometheus copies linked sandbox files into the workspace automatically.',
      'Sending files: to show the user an image or video, embed it in your answer with markdown and its workspace path, e.g. ![caption](games/snake/screenshot.png). To push a file to their phone or another channel, call delivery_send with action "present_file" or attachmentPath.',
    ].join('\n')
    : '[PROMETHEUS BRIDGE]\nYou are running inside Prometheus through the ChatGPT backend. The Prometheus tool bridge is not connected for this chat, so you cannot act on the user\'s computer; say so plainly if a request needs local tools. Files you create in your python sandbox are copied to the user when you link them as sandbox:/mnt/data/<name>.';
  const system = [clip(systemText, MAX_SYSTEM_CHARS), bridgeNote].filter(Boolean).join('\n\n');
  push('system', system, { is_visually_hidden_from_conversation: true });

  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const name = String((m as any).tool_name || m.name || 'tool');
      push('assistant', `[Prometheus tool result: ${name}]\n${clip(textOf(m.content), 8_000)}`);
      continue;
    }
    if (m.role === 'assistant') {
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const callText = calls.map((c) => `[Prometheus tool call: ${c?.function?.name || 'tool'}(${String(typeof c?.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c?.function?.arguments || {})).slice(0, 1_500)})]`).join('\n');
      push('assistant', [clip(textOf(m.content), MAX_MESSAGE_CHARS), callText].filter(Boolean).join('\n'));
      continue;
    }
    const parts = Array.isArray(m.content) ? m.content : null;
    const imageCount = parts ? parts.filter((p: any) => p?.type === 'image_url').length : 0;
    const text = clip(textOf(m.content), MAX_MESSAGE_CHARS);
    // Images on the latest user message are uploaded and attached by
    // attachImagesToLastUser(); older ones are only noted to keep requests small.
    push('user', imageCount ? `${text}\n\n[${imageCount} image(s) were attached to this earlier message]` : text);
  }

  // ChatGPT needs the turn to end on a user message.
  if (!out.length || out[out.length - 1].author.role !== 'user') push('user', 'Continue.');
  return out;
}

/**
 * Turn the final user message into a multimodal_text message carrying the
 * uploaded images (image_asset_pointer parts first, like the web client).
 */
export function attachImagesToLastUser(
  out: ReturnType<typeof buildChatGPTWebMessages>,
  images: ChatGPTWebUploadedImage[],
): void {
  if (!images.length) return;
  const last = out[out.length - 1];
  if (!last || last.author.role !== 'user') return;
  const text = String(last.content?.parts?.[last.content.parts.length - 1] || '')
    .replace(/\n\n\[\d+ image\(s\) were attached to this earlier message\]$/, '');
  last.content = {
    content_type: 'multimodal_text',
    parts: [
      ...images.map((img) => ({
        content_type: 'image_asset_pointer',
        asset_pointer: `file-service://${img.fileId}`,
        size_bytes: img.size,
        width: img.width,
        height: img.height,
      })),
      text,
    ],
  };
  last.metadata = {
    ...last.metadata,
    attachments: images.map((img) => ({ id: img.fileId, name: img.name, size: img.size, mime_type: img.mimeType, width: img.width, height: img.height })),
  };
}

export class ChatGPTWebAdapter {
  constructor(private readonly deps: ChatGPTWebAdapterDeps) {}

  async chat(messages: ChatMessage[], _model: string, options?: ChatOptions): Promise<ChatResult> {
    const providerId = this.deps.providerId || 'openai_codex';
    const mode = resolveChatGPTWebMode(options?.think === false ? 'false' : (typeof options?.think === 'string' ? options.think : undefined));
    const emit = (event: ModelStreamEvent) => {
      try { options?.onModelEvent?.({ ...event, provider: providerId, model: CHATGPT_WEB_MODEL } as ModelStreamEvent); } catch { /* UI callbacks never break the call */ }
    };

    const creds = await this.deps.getCredentials();
    const bridge = this.deps.getBridgeSource ? await this.deps.getBridgeSource().catch(() => null) : null;
    const chatMessages = buildChatGPTWebMessages(messages, bridge);
    // Real image input: upload the latest user message's images to ChatGPT's
    // file service. Previously they were dropped with an "omitted" note, so
    // ChatGPT answered "nothing came through" (2026-09-26 phone report).
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const pendingImages = extractImageParts(lastUser?.content).filter((img) => img.data.length <= MAX_IMAGE_BYTES);
    if (pendingImages.length) {
      const uploaded: ChatGPTWebUploadedImage[] = [];
      for (const img of pendingImages) {
        try { uploaded.push(await uploadChatGPTWebImage(creds, img, options?.abortSignal)); }
        catch (error: any) { console.warn(`[chatgpt-web] image upload failed: ${String(error?.message || error).slice(0, 200)}`); }
      }
      attachImagesToLastUser(chatMessages, uploaded);
      if (uploaded.length < pendingImages.length) {
        const last = chatMessages[chatMessages.length - 1];
        const note = `[${pendingImages.length - uploaded.length} image(s) could not be uploaded to ChatGPT]`;
        const parts = last.content.parts;
        parts[parts.length - 1] = `${parts[parts.length - 1] || ''}\n\n${note}`.trim();
      }
    }

    const controller = new AbortController();
    let abortReason = '';
    const abortFor = (reason: string) => {
      if (controller.signal.aborted) return;
      abortReason = reason;
      controller.abort();
    };
    const onExternalAbort = () => abortFor('ChatGPT request canceled by client');
    options?.abortSignal?.addEventListener?.('abort', onExternalAbort, { once: true });
    const requestTimer = setTimeout(() => abortFor(`ChatGPT request exceeded ${Math.round(REQUEST_TIMEOUT_MS / 60_000)} minutes`), REQUEST_TIMEOUT_MS);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    // Bridge tool calls ChatGPT has made that have not returned yet. Our tool
    // runs in the gateway while the SSE stream sits silent, so a long build or
    // browser step must not trip the idle abort (2026-12 "no activity" cutoffs).
    let openBridgeCalls = 0;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      const limit = openBridgeCalls > 0 ? BRIDGE_TOOL_IDLE_TIMEOUT_MS : IDLE_TIMEOUT_MS;
      idleTimer = setTimeout(() => abortFor(`ChatGPT stream had no activity for ${Math.round(limit / 1000)}s`), limit);
    };
    let rawTrace = '';

    const parser = new ChatGPTWebStreamParser({ inputMessageIds: chatMessages.map((m) => m.id) });
    let streamedText = '';
    let thinking = '';
    let actualModel = '';
    let streamError = '';
    let assistantStarted = false;

    const handle = (events: ChatGPTWebStreamEvent[]) => {
      for (const ev of events) {
        switch (ev.type) {
          case 'text_delta':
            if (!assistantStarted) {
              assistantStarted = true;
              emit({ type: 'assistant_item_start', itemId: ev.messageId, phase: 'final_answer', nativeType: 'chatgpt.message' });
            }
            streamedText += ev.text;
            options?.onToken?.(ev.text);
            emit({ type: 'assistant_delta', text: ev.text, itemId: ev.messageId, phase: 'final_answer', nativeType: 'chatgpt.delta' });
            break;
          case 'reasoning': {
            const line = `${ev.text}\n`;
            thinking += line;
            options?.onReasoningSummary?.(line);
            emit({ type: 'reasoning_delta', text: line, summary: true, nativeType: 'chatgpt.thoughts' });
            break;
          }
          case 'tool_start': {
            // Calls into the Prometheus connector already run (and render) as real
            // Prometheus tool rows through the bridge executor; only ChatGPT's own
            // tools and other apps get a ChatGPT-origin row here.
            const viaBridge = isBridgeCall(bridge, ev.connector);
            if (viaBridge) { openBridgeCalls++; resetIdle(); }
            if (!viaBridge) {
              emit({ type: 'tool_call_start', id: `chatgpt_${ev.id}`, name: ev.name, nativeType: 'chatgpt.tool_call' });
              emit({ type: 'tool_call_done', id: `chatgpt_${ev.id}`, name: ev.name, arguments: ev.args, nativeType: 'chatgpt.tool_call' });
            }
            emit({ type: 'provider_event', nativeType: 'chatgpt.tool_start', data: { id: `chatgpt_${ev.id}`, name: ev.name, args: ev.args, viaBridge, ...(ev.connector ? { connector: ev.connector.connector, tool: ev.connector.tool } : {}) } });
            break;
          }
          case 'tool_result': {
            const viaBridge = isBridgeCall(bridge, ev.connector);
            if (viaBridge && openBridgeCalls > 0) { openBridgeCalls--; resetIdle(); }
            emit({ type: 'provider_event', nativeType: 'chatgpt.tool_result', data: { id: `chatgpt_${ev.id}`, name: ev.name, result: ev.result, error: !!ev.error, viaBridge } });
            break;
          }
          case 'model':
            actualModel = ev.model;
            break;
          case 'conversation':
            try { this.deps.onConversationId?.(ev.conversationId); } catch { /* routing hint only */ }
            // The provider call may run in a model worker; the bridge lives in the
            // gateway, so the id travels as a model event to chat.router.
            emit({ type: 'provider_event', nativeType: 'chatgpt.conversation', data: { conversationId: ev.conversationId } } as any);
            break;
          case 'error':
            streamError = ev.message;
            break;
          default:
            break;
        }
      }
    };

    const wantTemporary = this.deps.temporaryChats ? this.deps.temporaryChats() : true;
    // chatgpt_sandbox delegations must be saved chats: the interpreter/download
    // endpoint answers 404 "You don't have access to this conversation" for
    // Temporary Chats (live 2026-09-26), so their files could never come back.
    // They are hidden afterwards like connector turns.
    const keepForFiles = !!(options as any)?.chatgptNoBridge;
    const userAborted = () => !!options?.abortSignal?.aborted;
    let streamFailure: (Error & { code?: string }) | null = null;
    try {
      resetIdle();
      let response: Response | null = null;
      // Retry transient failures (5xx, bot check, network) before any stream
      // exists; nothing has been sent to ChatGPT yet, so this is safe.
      for (let attempt = 0; ; attempt++) {
        try {
          response = await startConversation(creds, {
            messages: chatMessages,
            model: mode.slug,
            thinkingEffort: mode.thinkingEffort,
            temporary: wantTemporary && !keepForFiles,
            mcpSources: bridge ? [{ id: bridge.id, name: bridge.name, status: 'ONLY_ME' }] : undefined,
          }, controller.signal);
          break;
        } catch (error) {
          if (attempt >= 2 || controller.signal.aborted || !isTransientChatGPTWebError(error)) throw error;
          console.warn(`[chatgpt-web] start failed (${String((error as any)?.message || error).slice(0, 160)}); retrying`);
          await sleep((attempt + 1) * 3000, controller.signal);
          resetIdle();
        }
      }
      resetIdle();
      const reader = response!.body!.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdle();
        const text = decoder.decode(value, { stream: true });
        rawTrace += text;
        if (rawTrace.length > TRACE_RING_CHARS) rawTrace = rawTrace.slice(rawTrace.length - TRACE_RING_CHARS);
        // Debug: PROMETHEUS_CHATGPT_WEB_TRACE=<file> appends the raw SSE stream.
        if (process.env.PROMETHEUS_CHATGPT_WEB_TRACE) {
          try { fs.appendFileSync(process.env.PROMETHEUS_CHATGPT_WEB_TRACE, text); } catch { /* debug only */ }
        }
        handle(parser.push(text));
      }
      handle(parser.push(decoder.decode()));
      handle(parser.end());
    } catch (error: any) {
      if (controller.signal.aborted) {
        const err = new Error(abortReason || 'ChatGPT request aborted') as Error & { code?: string };
        err.code = userAborted() ? 'ABORTED' : 'CHATGPT_WEB_TIMEOUT';
        streamFailure = err;
      } else {
        streamFailure = error;
      }
      try { handle(parser.end()); } catch { /* best effort */ }
    } finally {
      clearTimeout(requestTimer);
      if (idleTimer) clearTimeout(idleTimer);
    }

    const conversationId = parser.getConversationId();
    let finalText = parser.getFinalText() || streamedText.trim();

    // Reconcile with the saved conversation. ChatGPT finishes the answer on
    // its side even when our stream drops or times out, so a cut-off turn gets
    // its real reply instead of "No response", and a garbled stream parse is
    // replaced by the server's copy.
    const needsRecovery = !!streamFailure || !parser.sawCompletion() || !finalText;
    if (conversationId && !userAborted() && (!streamFailure || needsRecovery)) {
      const recovered = await this.readServerAnswer(creds, conversationId, needsRecovery ? RECOVERY_WINDOW_MS : 0, options?.abortSignal);
      if (recovered?.text) {
        const differs = normalizeForCompare(recovered.text) !== normalizeForCompare(finalText);
        if (differs && finalText && !needsRecovery) this.saveTrace(rawTrace, conversationId, finalText, recovered.text);
        if (differs) {
          console.warn(`[chatgpt-web] using saved-conversation answer (${needsRecovery ? `recovered after ${streamFailure ? String(streamFailure.message || streamFailure).slice(0, 120) : 'incomplete stream'}` : 'stream parse disagreed'})`);
          if (!streamedText) {
            // Nothing reached the UI yet: stream the recovered answer so it shows.
            if (!assistantStarted) {
              assistantStarted = true;
              emit({ type: 'assistant_item_start', itemId: `recovered_${conversationId}`, phase: 'final_answer', nativeType: 'chatgpt.message' });
            }
            options?.onToken?.(recovered.text);
            emit({ type: 'assistant_delta', text: recovered.text, itemId: `recovered_${conversationId}`, phase: 'final_answer', nativeType: 'chatgpt.delta' });
          }
          finalText = recovered.text;
        }
        if (needsRecovery && !recovered.complete) {
          finalText += '\n\n_(ChatGPT was still working when Prometheus stopped waiting, so this reply may be incomplete.)_';
        }
        if (recovered.complete || finalText) streamFailure = null;
      }
    }
    options?.abortSignal?.removeEventListener?.('abort', onExternalAbort);
    if (streamFailure) {
      if (rawTrace) this.saveTrace(rawTrace, conversationId || 'unknown', finalText, '');
      throw streamFailure;
    }

    // Pull sandbox files back before the conversation is hidden: the download
    // endpoint is addressed by (conversation, message, path).
    const sandboxPaths = extractSandboxPaths(finalText);
    if (sandboxPaths.length && conversationId && this.deps.saveSandboxFile) {
      const messageIds = parser.getDownloadCandidateMessageIds();
      const saved: string[] = [];
      for (const sandboxPath of sandboxPaths.slice(0, 20)) {
        let savedPath = '';
        let lastErr = '';
        for (const messageId of messageIds.length ? messageIds : ['']) {
          try {
            const data = await downloadChatGPTSandboxFile(creds, conversationId, messageId, sandboxPath, options?.abortSignal);
            savedPath = await this.deps.saveSandboxFile(conversationId, sandboxPath.split('/').pop() || 'file', data);
            break;
          } catch (error: any) { lastErr = String(error?.message || error).slice(0, 200); }
        }
        // A file a nested chatgpt_sandbox delegate wrote lives in that
        // delegate's sandbox, not this conversation's, so the lookup answers
        // file_not_found even though Prometheus already saved it (2026-10-07
        // neon_survivor report). Reuse the copy saved moments ago.
        if (!savedPath && this.deps.findRecentSandboxFile) {
          try { savedPath = (await this.deps.findRecentSandboxFile(sandboxPath.split('/').pop() || '')) || ''; } catch { /* best effort */ }
        }
        if (savedPath) {
          finalText = finalText.split(`sandbox:${sandboxPath}`).join(savedPath.replace(/\\/g, '/'));
          saved.push(savedPath);
          emit({ type: 'provider_event', nativeType: 'chatgpt.sandbox_file', data: { sandboxPath, savedPath } } as any);
        } else {
          console.warn(`[chatgpt-web] sandbox download failed for ${sandboxPath}: ${lastErr}`);
          finalText += `\n\n_(Could not copy \`${sandboxPath}\` from ChatGPT's sandbox: ${lastErr || 'unknown error'})_`;
        }
      }
      if (saved.length) finalText += `\n\nSaved to your workspace: ${saved.map((p) => `\`${p.replace(/\\/g, '/')}\``).join(', ')}`;
    }
    // Connector turns cannot be Temporary Chats (ChatGPT drops apps there),
    // so hide the saved conversation instead to keep the sidebar clean.
    if ((bridge || keepForFiles) && wantTemporary && conversationId) {
      void hideConversation(creds, conversationId);
    }
    if (assistantStarted) emit({ type: 'assistant_item_done', text: finalText, phase: 'final_answer', nativeType: 'chatgpt.message' });
    if (!finalText) {
      throw new ChatGPTWebError('CHATGPT_WEB_STREAM', streamError ? `ChatGPT stream error: ${streamError}` : 'ChatGPT returned no answer text.');
    }
    return {
      message: { role: 'assistant', content: finalText },
      thinking: thinking.trim() || undefined,
      stopReason: 'stop',
      ...(actualModel ? { actualModel } : {}),
    } as ChatResult;
  }

  /**
   * Read the latest turn's answer from the saved conversation. With a window,
   * poll until ChatGPT marks the turn finished (or the window/abort ends).
   */
  private async readServerAnswer(
    creds: ChatGPTWebCredentials,
    conversationId: string,
    windowMs: number,
    abortSignal?: AbortSignal,
  ): Promise<{ text: string; complete: boolean } | null> {
    const signal = abortSignal && typeof (abortSignal as any).addEventListener === 'function' ? abortSignal : undefined;
    const deadline = Date.now() + windowMs;
    let best: { text: string; complete: boolean } | null = null;
    for (;;) {
      if (signal?.aborted) return best;
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 15_000);
        const onAbort = () => ctl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const convo = await fetchConversation(creds, conversationId, ctl.signal);
          const answer = extractLatestAnswer(convo, applyContentReferences);
          if (answer.text) best = { text: answer.text, complete: answer.complete };
          if (answer.complete) return best;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
        }
      } catch (error: any) {
        // Temporary chats and some errors cannot be read back; give up quietly.
        const status = (error as any)?.status;
        if (status === 404 || status === 401 || status === 403) return best;
      }
      if (Date.now() + RECOVERY_POLL_MS > deadline) return best;
      await sleep(RECOVERY_POLL_MS, signal);
    }
  }

  /** Save the raw SSE of a turn whose parse disagreed with the server (newest TRACE_KEEP_FILES kept). */
  private saveTrace(raw: string, conversationId: string, parsed: string, server: string): void {
    const dir = this.deps.traceDir || process.env.PROMETHEUS_CHATGPT_WEB_TRACE_DIR;
    if (!dir || !raw) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = path.join(dir, `${stamp}-${String(conversationId).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40)}`);
      fs.writeFileSync(`${base}.sse`, raw, 'utf8');
      fs.writeFileSync(`${base}.json`, JSON.stringify({ conversationId, parsed, server }, null, 2), 'utf8');
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sse')).sort();
      for (const old of files.slice(0, Math.max(0, files.length - TRACE_KEEP_FILES))) {
        try { fs.rmSync(path.join(dir, old)); fs.rmSync(path.join(dir, old.replace(/\.sse$/, '.json')), { force: true }); } catch { /* prune best effort */ }
      }
    } catch { /* diagnostics only */ }
  }
}
