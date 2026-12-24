// Initial window.* state shared with legacy desktop code. Loads before every other chat module.

// Terminal sessions state (loaded from server)
if (window.terminalSessions === undefined) window.terminalSessions = [];
if (window.mobileSessions === undefined) window.mobileSessions = [];
if (window.telegramSessions === undefined) window.telegramSessions = [];
if (window.discordSessions === undefined) window.discordSessions = [];
if (window.whatsappSessions === undefined) window.whatsappSessions = [];
if (window.channelSessionsByChannel === undefined) window.channelSessionsByChannel = {};
if (window._mainChatStreamLastSeqBySession === undefined) window._mainChatStreamLastSeqBySession = {};
if (window._mainChatStreamCatchupTimers === undefined) window._mainChatStreamCatchupTimers = {};
if (window.currentCreativeMode === undefined) window.currentCreativeMode = null;
if (window.browserCanvasState === undefined) {
  window.browserCanvasState = {
    surface: 'files',
    interactionMode: 'agent',
    controlCaptured: false,
    controlOwner: 'agent',
    streamActive: false,
    streamTransport: '',
    streamFocus: 'passive',
    streamStatus: '',
    streamLastFrameAt: 0,
    loading: false,
    lastError: '',
    frameFormat: 'png',
    active: false,
    browserDesignMode: false,
    browserDesignSelectMode: false,
    browserDesignSelections: [],
     profileKind: '',
     inhouseProfile: 'main',
     browserTarget: '',
     profileLabel: '',
     browserSessions: {},
     nativeTabs: [],
     activeNativeTabId: '',
     sessionId: '',
    followSessionId: '',
    url: '',
    title: '',
    lastRestorableUrl: '',
    lastRestorableTitle: '',
    lastTool: '',
    statusLabel: 'Browser idle',
    frameBase64: '',
    frameWidth: 0,
    frameHeight: 0,
    // Server-reported page geometry (used so overlay coords land on real pixels,
    // not on the magic-nudge hack the old client had to use).
    frameBitmapWidth: 0,
    frameBitmapHeight: 0,
    frameViewportWidth: 0,
    frameViewportHeight: 0,
    frameScrollX: 0,
    frameScrollY: 0,
    frameDevicePixelRatio: 1,
    selectedElement: null,
    namedElements: [],
    itemRoots: [],
    extractionSchemas: [],
    elementNameDraft: '',
    elementNameDraftKey: '',
    agentCursor: null,
    transientHighlight: null,
    knowledgeSite: '',
    knowledgeRequestedFor: '',
    selectionPending: false,
    teachSession: null,
    hoverElement: null,
    interactableMap: null,
    interactableMapRequestedAt: 0,
    interactableMapRequestId: '',
    updatedAt: 0,
   };
 }
if (!Array.isArray(window.browserCanvasState.nativeTabs)) window.browserCanvasState.nativeTabs = [];
if (typeof window.browserCanvasState.activeNativeTabId !== 'string') window.browserCanvasState.activeNativeTabId = '';

// Per-session streaming state — allows concurrent independent sessions
if (window._sessionThinking === undefined) window._sessionThinking = {};
if (window._sessionAbortControllers === undefined) window._sessionAbortControllers = {};
if (window._sessionStreamState === undefined) window._sessionStreamState = {};
if (window._sessionQueuedPrompts === undefined) window._sessionQueuedPrompts = {};
if (window._chatSendLocks === undefined) window._chatSendLocks = {};
if (window._localMainChatClientRequestIds === undefined) window._localMainChatClientRequestIds = {};
if (window._mainChatStreamActiveIdBySession === undefined) window._mainChatStreamActiveIdBySession = {};
if (window._desktopActiveChatRunMemory === undefined) window._desktopActiveChatRunMemory = {};
if (window._desktopPageLifecycleDisconnectedSessions === undefined) window._desktopPageLifecycleDisconnectedSessions = {};
if (window._editRerunAbortResetSessions === undefined) window._editRerunAbortResetSessions = new Set();
if (window._voicePendingTurns === undefined) window._voicePendingTurns = [];
if (window.sideChatLinks === undefined) window.sideChatLinks = [];
if (window.activeSideChatId === undefined) window.activeSideChatId = '';
if (window.sideChatSplitOpen === undefined) window.sideChatSplitOpen = false;
if (window.backgroundAgentDetailId === undefined) window.backgroundAgentDetailId = '';
if (window.currentProgressThinkingActive === undefined) window.currentProgressThinkingActive = false;
if (window.currentProgressThinkingText === undefined) window.currentProgressThinkingText = '';
window.editingUserMessageIndex = Number.isInteger(window.editingUserMessageIndex) ? window.editingUserMessageIndex : -1;
