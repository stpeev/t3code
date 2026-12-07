import type { DesktopBridge } from "./ipc.ts";

/**
 * Fork-added members of the desktop bridge. `vite-env.d.ts` types `window.desktopBridge`
 * as `DesktopBridge & DesktopBridgeFork` so the upstream interface stays untouched.
 */
export interface DesktopBridgeFork {
  focusRightPanelPopout: () => Promise<void>;
}

export type DesktopBridgeWithFork = DesktopBridge & DesktopBridgeFork;
