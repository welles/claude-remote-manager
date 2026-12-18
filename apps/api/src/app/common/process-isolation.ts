import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  childEnvironment,
  CLAUDE_CODE_SECRETS,
  isAppConfigVariable,
} from './child-environment';

/**
 * How the API starts processes. The API and everything a session runs
 * share the OS user (the container's user `claude`, or the developer), so
 * sessions can do what that user can do in a terminal. Child processes
 * inherit the API's environment without the app's secrets; session
 * processes also without the API's own configuration, and with
 * `SESSION_PATH` as their PATH (the user's profiles).
 */
export interface ProcessIsolation {
  /** PATH of session processes (`SESSION_PATH`); without it the API's. */
  sessionPath?: string;
}

/** Who a process is for: the API itself or a session. */
export type ProcessRole = 'api' | 'session';

/**
 * Absolute path of `name` in the directories of `path` (by default the
 * API's own PATH), or `null`.
 */
export function findExecutable(
  name: string,
  path: string = process.env['PATH'] ?? '',
): string | null {
  for (const dir of path.split(':')) {
    if (!dir || !isAbsolute(dir)) {
      continue;
    }
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * Starts processes for the API or for a session, see
 * {@link ProcessIsolation}.
 */
export class ProcessLauncher {
  /**
   * @param apiEnv variables only the API's own processes get, e.g.
   * `GIT_CONFIG_GLOBAL` for its git commands on mirrors.
   */
  constructor(
    readonly isolation: ProcessIsolation,
    private readonly apiEnv: Record<string, string> = {},
  ) {}

  /** Command line that runs `command` (the same for both roles). */
  command(
    _role: ProcessRole,
    command: string,
    args: readonly string[],
  ): { command: string; args: string[] } {
    return { command, args: [...args] };
  }

  /**
   * Environment of a process: for the API's own processes the API's
   * environment without secrets, plus the API-only variables; for session
   * processes the API's environment without secrets and without the API's
   * own configuration (`isAppConfigVariable`), with `SESSION_PATH` as
   * `PATH`. `keep` names secrets to pass anyway (Claude Code's login),
   * `extra` is added last.
   */
  environment(
    role: ProcessRole,
    extra: Record<string, string> = {},
    {
      keep = [],
      base = process.env,
    }: { keep?: readonly string[]; base?: NodeJS.ProcessEnv } = {},
  ): Record<string, string> {
    if (role === 'api') {
      return childEnvironment({ ...this.apiEnv, ...extra }, { keep, base });
    }
    const own = Object.fromEntries(
      Object.entries(base).filter(([name]) => !isAppConfigVariable(name)),
    );
    return childEnvironment(
      {
        ...(this.isolation.sessionPath
          ? { PATH: this.isolation.sessionPath }
          : {}),
        ...extra,
      },
      { keep, base: own },
    );
  }
}

/** Launcher without own session PATH (tests, defaults). */
export const SINGLE_USER = new ProcessLauncher({});

/** Secrets Claude Code itself may get. */
export const SESSION_SECRETS = CLAUDE_CODE_SECRETS;

/** Nest token of the {@link ProcessLauncher}. */
export const PROCESS_LAUNCHER = Symbol('PROCESS_LAUNCHER');
