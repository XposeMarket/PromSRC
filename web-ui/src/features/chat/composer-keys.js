// One decision per keydown. Only the main composer interprets an alternate busy action.
export function composerKeyAction(event, {phone=false, menu=false}={}) {
  if (event?.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.repeat) return 'none';
  if (menu) return 'select';
  if (phone || event.shiftKey || event.altKey) return 'newline';
  return event.ctrlKey || event.metaKey ? 'alternate' : 'send';
}
export function sendsChat(event) {
  const action = composerKeyAction(event);
  return action === 'send' || action === 'alternate';
}
