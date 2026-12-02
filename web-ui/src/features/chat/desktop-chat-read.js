// A selected id can point at a loading/error placeholder, or at a hidden pane.
// Acknowledge the transcript that actually painted, not the navigation request.
export function installDesktopChatRead(getSession, markRead) {
  function acknowledge() {
    if (window.currentMode !== 'chat' || document.hidden || !document.hasFocus()) return;
    const main = document.getElementById('chat-messages');
    function check(id, root, paneSelector) {
      if (!id || getSession(id)?.unread !== true || root?.dataset.streamSession !== id) return;
      const pane = paneSelector ? root.querySelector(paneSelector) : root;
      if (pane?.querySelector('[data-chat-message-index]') && pane.getClientRects().length) markRead(id);
    }
    check(window.activeChatSessionId, main, main?.classList.contains('side-chat-split-shell') ? '.side-chat-main-messages' : '');
    if (window.sideChatSplitOpen) check(window.activeSideChatId, document.getElementById('side-chat-messages'));
  }
  window.addEventListener('prometheus:chat-rendered', acknowledge);
  window.addEventListener('focus', acknowledge);
  document.addEventListener('visibilitychange', acknowledge);
}
