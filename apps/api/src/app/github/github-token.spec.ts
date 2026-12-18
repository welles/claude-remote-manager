import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubNotConfiguredError } from './github-errors';
import { GitHubToken, ghTokenReader, TOKEN_CACHE_MS } from './github-token';

describe('GitHubToken', () => {
  it('reads the token once and reuses it for a while', async () => {
    let now = 1_000_000;
    let reads = 0;
    const token = new GitHubToken(
      async () => `token-${++reads}`,
      () => now,
    );
    expect(await token.get()).toBe('token-1');
    now += TOKEN_CACHE_MS;
    expect(await token.get()).toBe('token-1');
    now += 1;
    expect(await token.get()).toBe('token-2');
    expect(reads).toBe(2);
  });

  it('shares one read between concurrent callers', async () => {
    let reads = 0;
    const token = new GitHubToken(async () => `token-${++reads}`);
    expect(await Promise.all([token.get(), token.get()])).toEqual([
      'token-1',
      'token-1',
    ]);
    expect(reads).toBe(1);
  });

  it('reads again after invalidate', async () => {
    let reads = 0;
    const token = new GitHubToken(async () => `token-${++reads}`);
    await token.get();
    token.invalidate();
    expect(await token.get()).toBe('token-2');
  });

  it('does not keep a failed read', async () => {
    let fail = true;
    const token = new GitHubToken(async () => {
      if (fail) {
        throw new Error('not logged in');
      }
      return 'token';
    });
    await expect(token.get()).rejects.toThrow('not logged in');
    fail = false;
    expect(await token.get()).toBe('token');
  });
});

describe('ghTokenReader', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gh-token-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const script = (body: string) => {
    const path = join(dir, 'gh');
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };

  it('returns what `gh auth token` prints, without prompts', async () => {
    const gh = script(
      'if [ "$*" = "auth token --hostname github.com" ] && [ "$GH_PROMPT_DISABLED" = 1 ]; then echo " gho_secret "; else exit 3; fi',
    );
    expect(await ghTokenReader(gh)()).toBe('gho_secret');
  });

  it("explains a failure with gh's first line of stderr", async () => {
    const gh = script(
      'echo "no oauth token found for github.com" >&2; echo "second line" >&2; exit 1',
    );
    const error = await ghTokenReader(gh)().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubNotConfiguredError);
    expect((error as Error).message).toContain(
      `\`${gh} auth token\` failed (no oauth token found for github.com); log in on the Settings page or with \`gh auth login\``,
    );
    expect((error as Error).message).not.toContain('second line');
  });

  it('refuses an empty token', async () => {
    const gh = script('exit 0');
    await expect(ghTokenReader(gh)()).rejects.toThrow('(no token)');
  });

  it('names a missing executable', async () => {
    await expect(ghTokenReader(join(dir, 'missing'))()).rejects.toThrow(
      '(ENOENT)',
    );
  });
});
