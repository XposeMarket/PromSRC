// One decision per keydown. Only the main composer interprets an alternate busy action.
export function composerKeyAction(event, {phone=false, menu=false}={}) {
  if (event?.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.repeat) return 'none';
  if (menu) return 'select';
  if (phone || event.altKey) return 'newline';
  const modifier = event.ctrlKey || event.metaKey;
  if (globalThis.document?.documentElement?.dataset?.chatSend === 'modifier') {
    if (!modifier) return 'newline';
    return event.shiftKey ? 'alternate' : 'send';
  }
  if (event.shiftKey) return 'newline';
  return modifier ? 'alternate' : 'send';
}
export function sendsChat(event, allowBusyAlternate = false) {
  if (!allowBusyAlternate && event?.shiftKey) return false;
  const action = composerKeyAction(event);
  return action === 'send' || action === 'alternate';
}
