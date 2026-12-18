import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The desktop of the machine in the browser (`DESKTOP_DISPLAY`): an X
 * display the user is logged in to (on the devbox the RDP session of
 * xrdp), shown with VNC, and the user's Chrome on it for Claude in Chrome.
 */
export interface DesktopConfig {
  /** The X display, e.g. `:10`. */
  display: string;
  /** Number of the display, e.g. `10` for `:10` and `:10.0`. */
  displayNumber: number;
  /** The display's X authority file (`DESKTOP_XAUTHORITY`). */
  xauthority: string;
  /** `x11vnc` (`X11VNC_EXECUTABLE`, default on the PATH). */
  x11vncExecutable: string;
  /** `wmctrl` (`WMCTRL_EXECUTABLE`, default on the PATH). */
  wmctrlExecutable: string;
  /** `systemd-run` (`SYSTEMD_RUN_EXECUTABLE`, default on the PATH). */
  systemdRunExecutable: string;
  /** Claude in Chrome for every Claude Code session (`DESKTOP_CHROME=on`). */
  chrome: ChromeConfig | null;
}

export interface ChromeConfig {
  /** The Chrome executable (`CHROME_EXECUTABLE`). */
  executable: string;
  /** The profile directory (`CHROME_USER_DATA_DIR`). */
  userDataDir: string;
}

/** Variables of the desktop configuration (none reach sessions). */
export const DESKTOP_CONFIG_VARIABLES = [
  'DESKTOP_DISPLAY',
  'DESKTOP_XAUTHORITY',
  'X11VNC_EXECUTABLE',
  'WMCTRL_EXECUTABLE',
  'SYSTEMD_RUN_EXECUTABLE',
  'DESKTOP_CHROME',
  'CHROME_EXECUTABLE',
  'CHROME_USER_DATA_DIR',
  'CHROME_BRIDGE',
] as const;

/**
 * `CHROME_BRIDGE` (`on` or `off`, default `off`): Claude in Chrome for every
 * Claude Code session through Anthropic's bridge, with a Chrome of the same
 * claude.ai account on another machine (e.g. in a container without a
 * desktop of its own).
 */
export function loadChromeBridge(
  value: (name: string) => string | undefined,
): boolean {
  const setting = value('CHROME_BRIDGE') ?? 'off';
  if (setting !== 'on' && setting !== 'off') {
    throw new Error('CHROME_BRIDGE must be on or off');
  }
  return setting === 'on';
}

/** `:10` or `:10.0` (local displays only); the display number, else `null`. */
export function parseDisplay(display: string): number | null {
  const match = /^:(\d{1,4})(?:\.\d{1,3})?$/.exec(display);
  return match ? Number(match[1]) : null;
}

/** The desktop configuration; `null` when `DESKTOP_DISPLAY` is not set. */
export function loadDesktop(
  value: (name: string) => string | undefined,
  home: string = homedir(),
): DesktopConfig | null {
  const display = value('DESKTOP_DISPLAY');
  const chromeSetting = value('DESKTOP_CHROME') ?? 'off';
  if (chromeSetting !== 'on' && chromeSetting !== 'off') {
    throw new Error('DESKTOP_CHROME must be on or off');
  }
  if (!display) {
    if (chromeSetting === 'on') {
      throw new Error('DESKTOP_CHROME=on needs DESKTOP_DISPLAY');
    }
    return null;
  }
  const displayNumber = parseDisplay(display);
  if (displayNumber === null) {
    throw new Error(
      `DESKTOP_DISPLAY must be a local X display such as :10, not ${display}`,
    );
  }
  const path = (name: string, fallback: string) =>
    resolve(value(name) ?? fallback);
  return {
    display,
    displayNumber,
    xauthority: path('DESKTOP_XAUTHORITY', join(home, '.Xauthority')),
    x11vncExecutable: value('X11VNC_EXECUTABLE') ?? 'x11vnc',
    wmctrlExecutable: value('WMCTRL_EXECUTABLE') ?? 'wmctrl',
    systemdRunExecutable: value('SYSTEMD_RUN_EXECUTABLE') ?? 'systemd-run',
    chrome:
      chromeSetting === 'on'
        ? {
            executable: value('CHROME_EXECUTABLE') ?? 'google-chrome-stable',
            userDataDir: path(
              'CHROME_USER_DATA_DIR',
              join(home, '.config/google-chrome'),
            ),
          }
        : null,
  };
}
