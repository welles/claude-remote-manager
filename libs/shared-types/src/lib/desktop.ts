/** The desktop of the machine in the browser (`GET /api/desktop`). */
export interface DesktopStatusDto {
  /** Whether the server has a desktop configured (`DESKTOP_DISPLAY`). */
  configured: boolean;
  /** Whether the desktop runs and can be shown now. */
  available: boolean;
  /** Why it cannot be shown, when not available. */
  reason: string | null;
  /** The X display, e.g. `:10`; `null` when not configured. */
  display: string | null;
  /** Claude in Chrome for Claude Code sessions; `null` when off. */
  chrome: { running: boolean } | null;
}

/** A window on the desktop (`GET /api/desktop/windows`). */
export interface DesktopWindowDto {
  /** X window id, e.g. `0x04000004`. */
  id: string;
  title: string;
  /** Program class (`WM_CLASS`), e.g. `google-chrome.Google-chrome`. */
  windowClass: string;
  /** Workspace of the window; -1 on all of them. */
  workspace: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** WebSocket path of the VNC stream of the desktop (binary RFB frames). */
export const DESKTOP_VNC_PATH = '/api/desktop/vnc';
