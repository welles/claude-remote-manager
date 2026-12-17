import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { DesktopConfig } from './desktop-config';

/** What the desktop code reads from `/proc` and the file system. */
export interface DesktopProbe {
  /** Whether the display's X socket exists. */
  displaySocket(displayNumber: number): boolean;
  /** Process ids of the API's user. */
  ownProcesses(): number[];
  /** A process's environment, `null` when it cannot be read. */
  environment(pid: number): Record<string, string> | null;
}

export const PROC_PROBE: DesktopProbe = {
  displaySocket: (displayNumber) =>
    existsSync(`/tmp/.X11-unix/X${displayNumber}`),
  ownProcesses: () => {
    const uid = process.getuid?.();
    const pids: number[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      try {
        if (uid === undefined || statSync(`/proc/${entry}`).uid === uid) {
          pids.push(Number(entry));
        }
      } catch {
        // Gone.
      }
    }
    return pids.sort((a, b) => a - b);
  },
  environment: (pid) => {
    try {
      return parseEnviron(readFileSync(`/proc/${pid}/environ`));
    } catch {
      return null;
    }
  },
};

/** Parses `/proc/<pid>/environ` (NUL-separated `NAME=value`). */
export function parseEnviron(data: Buffer): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of data.toString('utf8').split('\0')) {
    const at = entry.indexOf('=');
    if (at > 0) {
      env[entry.slice(0, at)] = entry.slice(at + 1);
    }
  }
  return env;
}

/** Why the desktop cannot be shown right now. */
export const NO_DISPLAY =
  'The desktop is not running: sign in to it once (over RDP) after the machine started.';

export type DesktopSession =
  | { found: true; env: Record<string, string> }
  | { found: false; reason: string };

/**
 * The desktop session on the configured display: the environment of the
 * oldest process of the user that runs on it (the session's own start, e.g.
 * the window manager's session), as a program started from the desktop
 * gets it: display, D-Bus of the session (Chrome reaches the keyring with
 * it), `XDG_*`. Programs the API starts there use it, with the configured
 * X authority unless the session names its own.
 */
export function findDesktopSession(
  config: DesktopConfig,
  probe: DesktopProbe = PROC_PROBE,
): DesktopSession {
  if (!probe.displaySocket(config.displayNumber)) {
    return { found: false, reason: NO_DISPLAY };
  }
  for (const pid of probe.ownProcesses()) {
    if (pid === process.pid) {
      continue;
    }
    const env = probe.environment(pid);
    const display = env?.['DISPLAY'];
    if (env && display && sameDisplay(display, config.displayNumber)) {
      return {
        found: true,
        env: {
          ...env,
          DISPLAY: config.display,
          XAUTHORITY: env['XAUTHORITY'] || config.xauthority,
        },
      };
    }
  }
  return { found: false, reason: NO_DISPLAY };
}

function sameDisplay(display: string, displayNumber: number): boolean {
  const match = /^(?:localhost|unix)?:(\d+)(?:\.\d+)?$/.exec(display);
  return match !== null && Number(match[1]) === displayNumber;
}

/**
 * The environment of the small X tools (`x11vnc`, `wmctrl`): only what
 * they need to reach the display.
 */
export function xToolEnvironment(
  config: DesktopConfig,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    PATH: base['PATH'] ?? '/run/current-system/sw/bin',
    HOME: base['HOME'] ?? '/',
    LANG: base['LANG'] ?? 'C.UTF-8',
    DISPLAY: config.display,
    XAUTHORITY: config.xauthority,
  };
}
