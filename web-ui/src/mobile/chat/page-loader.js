// Loads the chat page runtime on demand.

let mobileChatPageRendererPromise = null;
export function loadMobileChatPageRenderer() {
  if (!mobileChatPageRendererPromise) {
    mobileChatPageRendererPromise = import('../mobile-chat-page-runtime.js').then(({ renderChatPage }) => renderChatPage);
  }
  return mobileChatPageRendererPromise;
}
