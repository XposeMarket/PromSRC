import { takeBrowserScreenshot, type BrowserVisionScreenshot } from '../browser/state.js';

/** One frame for both the stream preview and the optional model image. A failed
 * explicit capture is terminal; an automatic observation needs its own result. */
export async function takeBrowserObservationScreenshot(
  sessionId: string,
  toolName: string,
  result: { error?: boolean; args?: Record<string, any>; data?: { browserCaptureId?: number } },
  capture: (sessionId: string) => Promise<BrowserVisionScreenshot | null>,
): Promise<BrowserVisionScreenshot | null> {
  const explicit = toolName === 'browser_vision_screenshot'
    || (toolName === 'browser_observe' && ['screenshot', 'vision_screenshot'].includes(result.args?.action));
  if (explicit && result.error) return null;
  const id = explicit
    ? result.data?.browserCaptureId
    : (await capture(sessionId).catch(() => null))?.captureId;
  return typeof id === 'number' ? takeBrowserScreenshot(sessionId, id) : null;
}
