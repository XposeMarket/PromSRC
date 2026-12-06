import type { DesktopBackend } from './desktop-backend';
import type { Win32DesktopHelperClient } from './desktop-platform-win32-helper';

type Backend = Pick<DesktopBackend, 'capture' | 'gatherContext'>;
type Helper = Pick<Win32DesktopHelperClient, 'available' | 'protocolVersion' | 'capture' | 'foregroundWindow'>;

/** A missing/old optional helper is a supported configuration, not a failed frame. */
export async function captureTaskDesktop(backend: Backend, helper: Helper | null) {
  const version = helper?.available ? await helper.protocolVersion() : undefined;
  if (version === 0) throw Error('Desktop helper unavailable'); // installed but not responding
  const native = version !== undefined && version >= 3 ? helper : null;
  const foreground = async () => {
    if (native) {
      const w = await native.foregroundWindow();
      return w.exists ? w.handle : undefined;
    }
    return (await backend.gatherContext()).activeWindow?.handle;
  };
  const target = await foreground();
  if (!target) throw Error('No foreground desktop target');
  // Once capture starts, never retry a refusal through another provider.
  const shot = await (native || backend).capture({ kind: 'all' });
  if (target !== await foreground()) throw Error('Desktop target changed');
  return { bytes: shot.png, bounds: shot.bounds, target: String(target), motionTarget: undefined };
}
