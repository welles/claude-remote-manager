import { execFile } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ChromeConfig, DesktopConfig } from './desktop-config';

const run = promisify(execFile);

/** How long `systemd-run` may take to hand Chrome to the user manager. */
export const SYSTEMD_RUN_TIMEOUT_MS = 5_000;
/**
 * How long a started Chrome may take to lock its profile; with
 * `systemd-run`, a session start waits at most 15 s for Chrome.
 */
export const CHROME_START_TIMEOUT_MS = 10_000;

/** What the Chrome launcher touches; replaced in tests. */
export interface ChromeHost {
  /** Target of the profile's `SingletonLock` (`<host>-<pid>`), else `null`. */
  profileLock(userDataDir: string): string | null;
  /** The command name of a process (`/proc/<pid>/comm`), else `null`. */
  command(pid: number): string | null;
  hostname(): string;
  /** Runs `systemd-run` with these arguments and environment. */
  systemdRun(
    executable: string,
    args: string[],
    env: Record<string, string>,
  ): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export const SYSTEM_CHROME_HOST: ChromeHost = {
  profileLock: (userDataDir) => {
    try {
      return readlinkSync(join(userDataDir, 'SingletonLock'));
    } catch {
      return null;
    }
  },
  command: (pid) => {
    try {
      return readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    } catch {
      return null;
    }
  },
  hostname: () => hostname(),
  systemdRun: async (executable, args, env) => {
    await run(executable, args, { env, timeout: SYSTEMD_RUN_TIMEOUT_MS });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Whether Chrome runs with the profile: Chrome links `SingletonLock` in
 * the profile directory to `<host>-<pid>` of its browser process while it
 * runs (a crashed Chrome leaves the link behind, so the process is
 * checked as well).
 */
export function chromeRunning(
  chrome: ChromeConfig,
  host: ChromeHost = SYSTEM_CHROME_HOST,
): boolean {
  const lock = host.profileLock(chrome.userDataDir);
  const match = lock ? /^(.+)-(\d+)$/.exec(lock) : null;
  if (!match || match[1] !== host.hostname()) {
    return false;
  }
  const command = host.command(Number(match[2]));
  // Chrome's browser process is `chrome` (its binary); a reused pid of a
  // crashpad handler, chromedriver or Chromium is not.
  return command === 'chrome';
}

/** Valid names of environment variables for `systemd-run --setenv`. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Arguments of `systemd-run` that start Chrome as a unit of the user's
 * service manager (it outlives the app's service and its restarts) with
 * the variables `names` of `systemd-run`'s own environment (see
 * {@link chromeEnvironment}): `--setenv=NAME` takes the value from there,
 * so no value shows in the command line, which every user can read.
 */
export function chromeLaunchArguments(
  chrome: ChromeConfig,
  names: readonly string[],
  unit: string,
): string[] {
  return [
    '--user',
    '--collect',
    '--quiet',
    `--unit=${unit}`,
    '--description=Google Chrome (started by Claude Remote Manager)',
    ...names.map((name) => `--setenv=${name}`),
    '--',
    chrome.executable,
    `--user-data-dir=${chrome.userDataDir}`,
  ];
}

/**
 * The environment of `systemd-run`, which passes it on to Chrome: the
 * desktop session's variables (see `sessionVariables`) and the display;
 * `systemd-run` itself needs the user's runtime directory and D-Bus to
 * reach the user's service manager.
 */
export function chromeEnvironment(
  config: DesktopConfig,
  sessionEnv: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(sessionEnv)) {
    if (VARIABLE_NAME.test(name) && !/[\n\0]/.test(value)) {
      env[name] = value;
    }
  }
  const uid = process.getuid?.() ?? 0;
  const runtimeDir =
    env['XDG_RUNTIME_DIR'] ?? base['XDG_RUNTIME_DIR'] ?? `/run/user/${uid}`;
  return {
    PATH: base['PATH'] ?? '/run/current-system/sw/bin',
    HOME: base['HOME'] ?? '/',
    ...env,
    DISPLAY: config.display,
    XDG_RUNTIME_DIR: runtimeDir,
    DBUS_SESSION_BUS_ADDRESS:
      env['DBUS_SESSION_BUS_ADDRESS'] ?? `unix:path=${runtimeDir}/bus`,
  };
}

/**
 * Starts Chrome on the desktop unless it runs, and waits until it holds
 * its profile. Resolves `true` when Chrome runs afterwards.
 */
export async function startChrome(
  config: DesktopConfig,
  chrome: ChromeConfig,
  sessionEnv: Record<string, string>,
  host: ChromeHost = SYSTEM_CHROME_HOST,
  timeoutMs = CHROME_START_TIMEOUT_MS,
): Promise<boolean> {
  if (chromeRunning(chrome, host)) {
    return true;
  }
  const env = chromeEnvironment(config, sessionEnv);
  await host.systemdRun(
    config.systemdRunExecutable,
    chromeLaunchArguments(chrome, Object.keys(env), `crm-chrome-${Date.now()}`),
    env,
  );
  for (let waited = 0; waited < timeoutMs; waited += 250) {
    if (chromeRunning(chrome, host)) {
      return true;
    }
    await host.sleep(250);
  }
  return chromeRunning(chrome, host);
}
