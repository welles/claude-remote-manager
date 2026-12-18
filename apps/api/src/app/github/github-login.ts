import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import type {
  GitHubLoginDto,
  GitHubLoginStatus,
} from '@claude-remote-manager/shared-types';
import { childEnvironment } from '../common/child-environment';
import { REQUIRED_SCOPES } from './github.service';

/**
 * Scopes the login asks for: those the app needs, and `admin:public_key`
 * so that the Settings page can add the SSH key to GitHub. (`gh` adds its
 * own defaults.)
 */
export const LOGIN_SCOPES: readonly string[] = [
  ...REQUIRED_SCOPES,
  'admin:public_key',
];

/** GitHub's device codes expire after 15 minutes. */
export const GITHUB_LOGIN_TIMEOUT_MS = 15 * 60_000;
/** How long gh may take to print the device code. */
export const DEVICE_CODE_TIMEOUT_MS = 60_000;
const SETUP_GIT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 64 * 1024;

/** The one-time code `gh auth login --web` prints, e.g. `AB12-CD34`. */
export function deviceCode(output: string): string | null {
  return /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(output)?.[1] ?? null;
}

/** The page `gh auth login --web` asks to open. */
export function devicePage(output: string): string | null {
  return /https:\/\/github\.com\/login\/device\b\S*/.exec(output)?.[0] ?? null;
}

/** The last meaningful lines of `gh`'s output, for an error message. */
function lastLines(output: string): string {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.includes('one-time code') &&
        !line.includes('login/device') &&
        !line.includes('clipboard'),
    )
    .slice(-3)
    .join('\n');
}

/**
 * The owner's GitHub login from the web UI: runs `gh auth login --web` as
 * the user the API runs as (the same login `gh` in a terminal and the
 * sessions use), shows its device code, and after the owner entered it on
 * GitHub sets git up to use the login for HTTPS (`gh auth setup-git`).
 * One login at a time (until its git setup ended, unless cancelled); a new start
 * replaces a failed or finished one. Each login has a generation number,
 * so that a replaced or cancelled one never writes the state again.
 */
export class GitHubLogin {
  private status: GitHubLoginStatus = 'idle';
  private url: string | null = null;
  private userCode: string | null = null;
  private error: string | null = null;
  private child: ChildProcess | null = null;
  /** A login runs: gh, or the git setup after it. */
  private busy = false;
  private generation = 0;

  constructor(
    private readonly executable: string,
    /** After a successful login, e.g. to forget the cached token. */
    private readonly loggedIn: () => void,
    private readonly timeoutMs = GITHUB_LOGIN_TIMEOUT_MS,
    private readonly codeTimeoutMs = DEVICE_CODE_TIMEOUT_MS,
  ) {}

  state(): GitHubLoginDto {
    return {
      status: this.status,
      url: this.url,
      userCode: this.userCode,
      error: this.error,
    };
  }

  /** Starts a login, or returns the one already running. */
  start(): GitHubLoginDto {
    if (this.busy) {
      return this.state();
    }
    const generation = ++this.generation;
    const current = () => this.generation === generation;
    this.busy = true;
    this.status = 'starting';
    this.url = null;
    this.userCode = null;
    this.error = null;
    const child = spawn(
      this.executable,
      [
        'auth',
        'login',
        '--hostname',
        'github.com',
        '--git-protocol',
        'https',
        '--web',
        // No keyring in a container: the token goes to gh's hosts.yml.
        '--insecure-storage',
        '--scopes',
        LOGIN_SCOPES.join(','),
      ],
      {
        cwd: tmpdir(),
        // No browser on the server: gh prints the page instead.
        env: childEnvironment({ BROWSER: 'true' }),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    this.child = child;
    // gh may ask to press Enter before it opens the page.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end('\n');
    let output = '';
    let noCode = false;
    let expired = false;
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT);
      if (!current() || this.status !== 'starting') {
        return;
      }
      const code = deviceCode(output);
      const page = devicePage(output);
      if (code && page) {
        this.userCode = code;
        this.url = page;
        this.status = 'waiting';
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => {
      expired = true;
      child.kill('SIGTERM');
    }, this.timeoutMs);
    // A gh that prints no code (hangs, or words it differently) ends too.
    const codeTimer = setTimeout(() => {
      if (current() && this.status === 'starting') {
        noCode = true;
        child.kill('SIGTERM');
      }
    }, this.codeTimeoutMs);
    const finish = (error: string | null) => {
      clearTimeout(timer);
      clearTimeout(codeTimer);
      if (!current() || this.child !== child) {
        return;
      }
      this.child = null;
      if (error !== null) {
        this.busy = false;
        this.fail(error);
        return;
      }
      this.setupGit().then(
        () => {
          // Logged in: also when the login was cancelled meanwhile.
          this.loggedIn();
          if (current()) {
            this.busy = false;
            this.status = 'done';
          }
        },
        (problem: Error) => {
          // Logged in all the same: the API's own git uses the token.
          this.loggedIn();
          if (current()) {
            this.busy = false;
            this.fail(`logged in, but ${problem.message}`);
          }
        },
      );
    };
    child.on('error', (error) => finish(error.message));
    child.on('close', (code, signal) =>
      finish(
        code === 0
          ? null
          : noCode
            ? 'gh printed no device code'
            : expired
              ? 'the code was not entered in time'
              : signal
                ? `gh auth login was stopped (${signal})`
                : lastLines(output) ||
                  `gh auth login failed (exit code ${code})`,
      ),
    );
    return this.state();
  }

  /** Stops a running login. */
  cancel(): GitHubLoginDto {
    // gh has ended already (logged in): let its git setup finish.
    if (this.child && this.child.exitCode !== null) {
      return this.state();
    }
    if (this.busy) {
      this.stop();
      this.status = 'idle';
      this.url = null;
      this.userCode = null;
      this.error = null;
    }
    return this.state();
  }

  /** Ends a running login (also when the API stops). */
  stop(): void {
    this.generation++;
    this.busy = false;
    this.child?.kill('SIGTERM');
    this.child = null;
  }

  private fail(error: string | null): void {
    this.status = 'failed';
    this.url = null;
    this.userCode = null;
    this.error = error || 'gh auth login failed';
  }

  /** Lets git use the login for https://github.com (`gh auth setup-git`). */
  private setupGit(): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(
        this.executable,
        ['auth', 'setup-git', '--hostname', 'github.com'],
        {
          cwd: tmpdir(),
          env: childEnvironment({ GH_PROMPT_DISABLED: '1' }),
          timeout: SETUP_GIT_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT,
        },
        (error, _stdout, stderr) => {
          if (error) {
            reject(
              new Error(
                `gh auth setup-git failed: ${stderr.trim().split('\n')[0] || error.message}`,
              ),
            );
            return;
          }
          resolve();
        },
      );
    });
  }
}
