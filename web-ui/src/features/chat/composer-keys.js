// One decision per keydown. Only the main composer interprets an alternate busy action.
// IME composition (isComposing or keyCode 229), handled events and Enter auto-repeat never act.
export function ignoresComposerKey(event) {
  return !!(event?.isComposing || event?.keyCode === 229 || event?.defaultPrevented || (event?.key === 'Enter' && event?.repeat));
}
export function composerKeyAction(event, {phone=false, menu=false}={}) {
  if (event?.key !== 'Enter' || ignoresComposerKey(event)) return 'none';
  if (menu) return 'select';
  if (phone || event.shiftKey || event.altKey) return 'newline';
  return event.ctrlKey || event.metaKey ? 'alternate' : 'send';
}
export function sendsChat(event) {
  const action = composerKeyAction(event);
  return action === 'send' || action === 'alternate';
}
// Inline onkeydown attributes in rendered cards (task and agent inputs) call this global.
if (typeof window !== 'undefined') window.pmSendsChat = sendsChat;
