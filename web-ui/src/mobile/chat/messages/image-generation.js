// Tell from a turn's tool entries whether a foreground image is still being generated.

function _imageGenerationToolName(value) {
  const raw = typeof value === 'string'
    ? value
    : String(
      value?.action
      || value?.name
      || value?.toolName
      || value?.tool_name
      || value?.tool
      || value?.label
      || '',
    );
  return raw.trim().replace(/[^a-z0-9_]+/gi, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').toLowerCase();
}

function _isImageGenerationToolName(value) {
  return [
    'generate_image',
    'image_gen',
    'imagegen',
    'image_generation',
    'voice_generate_image',
    'creative_generate_image_shot',
  ].includes(_imageGenerationToolName(value));
}

function _imageGenerationEntryAction(entry) {
  const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  return _imageGenerationToolName(
    activity.action
    || activity.toolName
    || activity.tool_name
    || activity.name
    || extra.action
    || extra.toolName
    || extra.tool_name
    || extra.name
    || entry?.action
    || entry?.toolName
    || entry?.tool_name
    || entry?.name,
  );
}

function _imageGenerationEntryPresentationMode(entry) {
  const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const args = activity.args && typeof activity.args === 'object'
    ? activity.args
    : extra.args && typeof extra.args === 'object'
      ? extra.args
      : entry?.args && typeof entry.args === 'object'
        ? entry.args
        : {};
  return String(
    args.presentation_mode
    || args.presentationMode
    || activity.presentation_mode
    || activity.presentationMode
    || extra.presentation_mode
    || extra.presentationMode
    || entry?.presentation_mode
    || entry?.presentationMode
    || '',
  ).trim().toLowerCase();
}

function _imageGenerationEntryKey(entry, action) {
  const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  return String(
    activity.callId
    || activity.call_id
    || activity.activityId
    || extra.callId
    || extra.call_id
    || extra.toolCallId
    || extra.tool_call_id
    || entry?.callId
    || entry?.call_id
    || entry?.toolCallId
    || entry?.eventKey
    || extra.eventKey
    || `${action || 'image'}:anonymous`,
  ).trim();
}

export function _hasPendingImageGeneration(message) {
  if (message?.streaming !== true
    || message?.finalResponseStarted === true
    || message?._pmFinalReceived === true
    || message?._pmLiveActivityCompleted === true
    || message?._done === true) return false;
  const rawEntries = [
    ...(Array.isArray(message.processEntries) ? message.processEntries : []),
    ...(Array.isArray(message.liveTraceEntries) ? message.liveTraceEntries : []),
  ];
  const entries = [];
  const seen = new Set();
  rawEntries.forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    const type = String(entry?.type || '').toLowerCase();
    const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
    const eventKey = String(extra.eventKey || entry.eventKey || '').trim();
    const callId = String(activity.callId || activity.call_id || activity.activityId || extra.callId || extra.call_id || extra.toolCallId || extra.tool_call_id || entry.callId || entry.call_id || entry.toolCallId || '').trim();
    const text = String(entry?.text || entry?.content || entry?.message || '').replace(/\s+/g, ' ').trim();
    const key = `${type}|${eventKey || callId || text}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(entry);
  });
  const activeImageCalls = new Set();
  let observedImageActivity = false;
  entries.forEach((entry) => {
    const type = String(entry?.type || '').toLowerCase();
    const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
    const action = _imageGenerationEntryAction(entry);
    if (!_isImageGenerationToolName(action)) return;
    const presentationMode = _imageGenerationEntryPresentationMode(entry);
    const key = _imageGenerationEntryKey(entry, action);
    const hasIdentity = !!(
      entry?.callId
      || entry?.eventKey
      || extra.callId
      || extra.call_id
      || extra.toolCallId
      || extra.tool_call_id
      || extra.eventKey
      || activity.callId
      || activity.activityId
    );
    if (type === 'result' || type === 'error' || type === 'tool_result') {
      if (presentationMode === 'background') return;
      if (entry?.callId || entry?.eventKey || extra.callId || extra.call_id || extra.toolCallId || extra.tool_call_id || extra.eventKey || activity.callId || activity.activityId) activeImageCalls.delete(key);
      else activeImageCalls.clear();
      return;
    }
    if (type === 'tool' || type === 'call' || type === 'tool_call') {
      if (presentationMode !== 'foreground') return;
      observedImageActivity = true;
      activeImageCalls.add(key);
      return;
    }
    // Progress/preparation rows can describe an image call, but must never
    // create the foreground loader by themselves. If they belong to an
    // already-identified foreground call, let the call remain pending.
    if (presentationMode === 'background' || !hasIdentity || !activeImageCalls.has(key)) return;
  });
  return observedImageActivity && activeImageCalls.size > 0;
}
