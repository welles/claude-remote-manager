import { hostname } from 'node:os';
import type { DesktopWindowDto } from '@claude-remote-manager/shared-types';

/** An X window id as `wmctrl` writes it. */
export const WINDOW_ID = /^0x[0-9a-f]{1,8}$/;

/** Windows that are part of the desktop itself, not programs. */
const DESKTOP_CLASSES = [/^nemo-desktop\./i, /^desktop_window\./i];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses `wmctrl -lGx`: id, workspace, x, y, width, height, class, client
 * host, title. Class and title may contain spaces, so the class ends at
 * the client host (this machine's name, or `N/A`); a window of another
 * client host keeps its first word as class. Leaves out windows on every
 * workspace (panels, docks) and the desktop's own window.
 */
export function parseWindowList(
  output: string,
  host: string = hostname(),
): DesktopWindowDto[] {
  const hosts = [escapeRegExp(host), 'N/A'].join('|');
  const pattern = new RegExp(
    `^(0x[0-9a-f]+)\\s+(-?\\d+)\\s+(-?\\d+)\\s+(-?\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(?:(.+?)\\s+(?:${hosts})(?=\\s|$)|(\\S+)\\s+\\S+)(?: (.*))?$`,
  );
  const windows: DesktopWindowDto[] = [];
  for (const line of output.split('\n')) {
    const match = pattern.exec(line);
    if (!match) {
      continue;
    }
    const [, id, workspace, x, y, width, height, known, other, title] = match;
    const windowClass = known ?? other;
    if (
      Number(workspace) < 0 ||
      DESKTOP_CLASSES.some((regex) => regex.test(windowClass))
    ) {
      continue;
    }
    windows.push({
      id,
      title: (title ?? '').trim(),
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
