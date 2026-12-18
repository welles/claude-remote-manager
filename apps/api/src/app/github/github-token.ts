import { execFile } from 'node:child_process';
import { childEnvironment } from '../common/child-environment';
import { GitHubNotConfiguredError } from './github-errors';

/** Reads the owner's GitHub token. */
export type TokenReader = () => Promise<string>;

/** A token read is reused this long, so `gh` does not run per request. */
export const TOKEN_CACHE_MS = 5 * 60_000;
const GH_TIMEOUT_MS = 15_000;

/**
 * The token of the owner's `gh` login (`gh auth token`), as `gh` in a
 * terminal of the user the API runs as would use it. Anything that can
 * run `gh` as that user can read it too: sessions use the same login
 * themselves.
 */
export function ghTokenReader(executable: string): TokenReader {
  return () =>
    new Promise((resolve, reject) => {
      execFile(
        executable,
        ['auth', 'token', '--hostname', 'github.com'],
        {
          env: childEnvironment({ GH_PROMPT_DISABLED: '1' }),
          timeout: GH_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
        },
        (error, stdout, stderr) => {
          const token = stdout.trim();
          if (error || !token) {
            const detail =
              stderr.trim().split('\n')[0] ||
              (error as NodeJS.ErrnoException | null)?.code ||
              error?.message ||
              'no token';
            reject(
              new GitHubNotConfiguredError(
                `\`${executable} auth token\` failed (${detail}); log in on the Settings page or with \`gh auth login\` as the user the service runs as`,
              ),
            );
            return;
          }
          resolve(token);
        },
      );
    });
}

/**
 * The token every GitHub request of the app uses: the owner's own, so
 * everything the app does on GitHub (clones, pushes, pull requests,
 * merges, replies) is done as the owner. Cached for
 * {@link TOKEN_CACHE_MS}; {@link invalidate} after GitHub refused it.
 */
export class GitHubToken {
  private cached: { at: number; value: Promise<string> } | null = null;

  constructor(
    private readonly read: TokenReader,
    private readonly now: () => number = Date.now,
  ) {}

  get(): Promise<string> {
    if (!this.cached || this.now() - this.cached.at > TOKEN_CACHE_MS) {
      const value = this.read();
      this.cached = { at: this.now(), value };
      value.catch(() => {
        if (this.cached?.value === value) {
          this.cached = null;
        }
      });
    }
    return this.cached.value;
  }

  /** Forgets the cached token (e.g. after a 401), so the next get reads it. */
  invalidate(): void {
    this.cached = null;
  }
}
