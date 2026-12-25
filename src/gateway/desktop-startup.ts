import { callInHouseBrowser, isInHouseBrowserAvailable } from './browser/inhouse';

export interface DesktopStartupStatus {
  supported: boolean;
  enabled: boolean;
  /** Why it is unavailable, or what the user still has to do. Empty when there is nothing to say. */
  reason: string;
}

/**
 * "Start Prometheus when you sign in". The desktop app owns the operating system
 * entry (electron/login-startup.js); the gateway asks it over the local RPC, so
 * the desktop, a paired phone and the agent all see the same state.
 */
async function callDesktop(payload: { enabled?: boolean }): Promise<DesktopStartupStatus> {
  try {
    return await callInHouseBrowser<DesktopStartupStatus>('login-startup', payload, 8_000);
  } catch (error: any) {
    const message = String(error?.message || error);
    // The gateway can be newer than the running desktop app until it is reopened.
    if (/Unknown native browser RPC route/i.test(message)) throw new Error('Close and reopen Prometheus on the computer, then try again.');
    if (error?.inHouseTransport) throw new Error('The Prometheus desktop app did not answer. Try again in a moment.');
    throw new Error(message);
  }
}

export async function getDesktopStartup(): Promise<DesktopStartupStatus> {
  if (!isInHouseBrowserAvailable()) {
    return { supported: false, enabled: false, reason: 'Open the Prometheus desktop app on the computer to change this.' };
  }
  return callDesktop({});
}

export async function setDesktopStartup(enabled: unknown): Promise<DesktopStartupStatus> {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false.');
  const current = await getDesktopStartup();
  if (!current.supported) throw new Error(current.reason);
  return callDesktop({ enabled });
}
