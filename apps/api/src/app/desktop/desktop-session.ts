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
  | {
      found: true;
      /**
       * The environment for programs started on the desktop (see
       * {@link findDesktopSession}); `null` when no process of the
       * desktop session itself was found, only others on the display.
       */
      env: Record<string, string> | null;
    }
  | { found: false; reason: string };

/** Why Chrome is not started without the session's environment. */
export const NO_SESSION_ENVIRONMENT =
  "The desktop session's environment (its D-Bus) was not found; Chrome is not started without it, so that it keeps reaching its saved sign-ins.";

/** Variables of the desktop session that programs started on it get. */
const SESSION_VARIABLES = new Set([
  'DBUS_SESSION_BUS_ADDRESS',
  'DESKTOP_SESSION',
  'XAUTHORITY',
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'SSH_AUTH_SOCK',
  'NIX_PROFILES',
  'NIX_PATH',
  'LOCALE_ARCHIVE',
  'PULSE_SERVER',
]);
const SESSION_VARIABLE_PREFIXES = [
  'XDG_',
  'LC_',
  'GTK_',
  'GDK_',
  'GIO_',
  'QT_',
  'XCURSOR_',
  'GNOME_KEYRING_',
];

/** The desktop session's variables a program started there gets. */
export function sessionVariables(
  env: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (
      SESSION_VARIABLES.has(name) ||
      SESSION_VARIABLE_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      result[name] = value;
    }
  }
  return result;
}

/**
 * The desktop on the configured display: its X socket and a process of the
 * user on it. For programs started there (Chrome), the environment of the
 * desktop session itself, as a program started from the desktop gets it:
 * that of the oldest process on the display that has the session's D-Bus
 * and names the desktop (`XDG_CURRENT_DESKTOP` or `DESKTOP_SESSION`; on
 * Cinnamon the session's daemons, not the X server or xrdp's helpers,
 * which lack them: Chrome without the session's D-Bus and desktop would
 * choose another password store and lose its sign-ins). Only the
 * session's own variables ({@link sessionVariables}), with the display and
 * the configured X authority unless the session names its own.
 */
export function findDesktopSession(
  config: DesktopConfig,
  probe: DesktopProbe = PROC_PROBE,
): DesktopSession {
  if (!probe.displaySocket(config.displayNumber)) {
    return { found: false, reason: NO_DISPLAY };
  }
  let onDisplay = false;
  for (const pid of probe.ownProcesses()) {
    if (pid === process.pid) {
      continue;
    }
    const env = probe.environment(pid);
    const display = env?.['DISPLAY'];
    if (!env || !display || !sameDisplay(display, config.displayNumber)) {
      continue;
    }
    onDisplay = true;
    if (
      env['DBUS_SESSION_BUS_ADDRESS'] &&
      (env['XDG_CURRENT_DESKTOP'] || env['DESKTOP_SESSION'])
    ) {
      return {
        found: true,
        env: {
          ...sessionVariables(env),
          DISPLAY: config.display,
          XAUTHORITY: env['XAUTHORITY'] || config.xauthority,
        },
      };
    }
  }
  return onDisplay
    ? { found: true, env: null }
    : { found: false, reason: NO_DISPLAY };
}

function sameDisplay(display: string, displayNumber: number): boolean {
  // Only local displays: `localhost:10` is a TCP display, e.g. the
  // first `ssh -X` session, not the desktop `:10`.
  const match = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display);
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
