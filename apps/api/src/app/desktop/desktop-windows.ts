import type { DesktopWindowDto } from '@claude-remote-manager/shared-types';

/** An X window id as `wmctrl` writes it. */
export const WINDOW_ID = /^0x[0-9a-f]{1,8}$/;

/** Windows that are part of the desktop itself, not programs. */
const DESKTOP_CLASSES = [/^nemo-desktop\./i, /^desktop_window\./i];

/**
 * Parses `wmctrl -lGx`: id, workspace, x, y, width, height, class, client
 * host, title (which may contain spaces). Leaves out windows on every
 * workspace (panels, docks) and the desktop's own window.
 */
export function parseWindowList(output: string): DesktopWindowDto[] {
  const windows: DesktopWindowDto[] = [];
  for (const line of output.split('\n')) {
    const match =
      /^(0x[0-9a-f]+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+\S+ ?(.*)$/.exec(
        line,
      );
    if (!match) {
      continue;
    }
    const [, id, workspace, x, y, width, height, windowClass, title] = match;
    if (
      Number(workspace) < 0 ||
      DESKTOP_CLASSES.some((pattern) => pattern.test(windowClass))
    ) {
      continue;
    }
    windows.push({
      id,
      title: title.trim(),
      windowClass,
      workspace: Number(workspace),
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
    });
  }
  return windows;
}
