import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubLoginDto } from '@claude-remote-manager/shared-types';
import {
  GitHubLogin,
  LOGIN_SCOPES,
  deviceCode,
  devicePage,
} from './github-login';

/** Waits until the login reaches one of `statuses`. */
async function until(
  login: GitHubLogin,
  ...statuses: GitHubLoginDto['status'][]
): Promise<GitHubLoginDto> {
  for (let i = 0; i < 500; i++) {
    const state = login.state();
    if (statuses.includes(state.status)) {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`still ${login.state().status}`);
}

describe('GitHubLogin', () => {
  let dir: string;
  let gh: string;
  /** The fake gh ends the login when this file exists (its content: exit code). */
  let release: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-gh-login-'));
    gh = join(dir, 'gh');
    release = join(dir, 'release');
    // Stands in for gh: `auth login --web` prints the device code and waits
    // until the test releases it; `auth setup-git` leaves a mark.
    writeFileSync(
      gh,
      `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$2" in
  login)
    echo "BROWSER=$BROWSER" > "${dir}/env"
    if [ -e "${dir}/silent" ]; then exec sleep 30; fi
    echo "! First copy your one-time code: AB12-CD34" >&2
    echo "Open this URL to continue in your web browser: https://github.com/login/device" >&2
    while [ ! -e "${release}" ]; do sleep 0.02; done
    code=$(cat "${release}")
    if [ "$code" = 0 ]; then echo "✓ Logged in as owner"; exit 0; fi
    echo "error: authentication denied" >&2
    exit "$code"
    ;;
  setup-git)
    if [ -e "${dir}/slow-setup" ]; then
      while [ ! -e "${dir}/setup-release" ]; do sleep 0.02; done
    fi
    [ -e "${dir}/setup-git-fails" ] && { echo "no git" >&2; exit 1; }
    touch "${dir}/setup-git"
    ;;
esac
`,
    );
    chmodSync(gh, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const calls = () =>
    readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

  it('shows the device code, then sets git up and reports the login', async () => {
    let loggedIn = 0;
    const login = new GitHubLogin(gh, () => loggedIn++);
    expect(login.state().status).toBe('idle');
    expect(login.start().status).toBe('starting');
    expect(await until(login, 'waiting')).toEqual({
      status: 'waiting',
      url: 'https://github.com/login/device',
      userCode: 'AB12-CD34',
      error: null,
    });
    // A second start while it runs keeps the running login.
    expect(login.start().userCode).toBe('AB12-CD34');
    writeFileSync(release, '0');
    expect((await until(login, 'done', 'failed')).status).toBe('done');
    expect(loggedIn).toBe(1);
    expect(existsSync(join(dir, 'setup-git'))).toBe(true);
    expect(calls()).toEqual([
      `auth login --hostname github.com --git-protocol https --web --insecure-storage --scopes ${LOGIN_SCOPES.join(',')}`,
      'auth setup-git --hostname github.com',
    ]);
    expect(readFileSync(join(dir, 'env'), 'utf8').trim()).toBe('BROWSER=true');
  });

  it('asks for the scopes the app needs and the SSH key scope', () => {
    expect(LOGIN_SCOPES).toEqual(
      expect.arrayContaining([
        'repo',
        'workflow',
        'read:org',
        'admin:public_key',
      ]),
    );
  });

  it("reports gh's error when the login fails", async () => {
    let loggedIn = 0;
    const login = new GitHubLogin(gh, () => loggedIn++);
    login.start();
    await until(login, 'waiting');
    writeFileSync(release, '1');
    expect(await until(login, 'failed')).toEqual({
      status: 'failed',
      url: null,
      userCode: null,
      error: 'error: authentication denied',
    });
    expect(loggedIn).toBe(0);
    // A new start replaces the failed one.
    rmSync(release);
    expect(login.start().status).toBe('starting');
    await until(login, 'waiting');
    login.cancel();
  });

  it('counts a login whose git setup failed, and says so', async () => {
    writeFileSync(join(dir, 'setup-git-fails'), '');
    let loggedIn = 0;
    const login = new GitHubLogin(gh, () => loggedIn++);
    login.start();
    await until(login, 'waiting');
    writeFileSync(release, '0');
    const state = await until(login, 'done', 'failed');
    expect(state.status).toBe('failed');
    expect(state.error).toBe('logged in, but gh auth setup-git failed: no git');
    expect(loggedIn).toBe(1);
  });

  it('keeps the login running until its git setup ended', async () => {
    writeFileSync(join(dir, 'slow-setup'), '');
    let loggedIn = 0;
    const login = new GitHubLogin(gh, () => loggedIn++);
    login.start();
    await until(login, 'waiting');
    writeFileSync(release, '0');
    // gh ended; the git setup waits.
    for (
      let i = 0;
      i < 200 && !calls().includes('auth setup-git --hostname github.com');
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Another start does not start a second gh.
    expect(login.start().status).toBe('waiting');
    expect(
      calls().filter((call) => call.startsWith('auth login')),
    ).toHaveLength(1);
    // Cancelled now: the finished setup does not bring the old login back.
    expect(login.cancel().status).toBe('idle');
    writeFileSync(join(dir, 'setup-release'), '');
    for (let i = 0; i < 200 && loggedIn === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(loggedIn).toBe(1);
    expect(login.state().status).toBe('idle');
  });

  it('gives up when gh prints no device code', async () => {
    writeFileSync(join(dir, 'silent'), '');
    const login = new GitHubLogin(gh, () => undefined, 60_000, 200);
    login.start();
    expect((await until(login, 'failed')).error).toBe(
      'gh printed no device code',
    );
  });

  it('cancels a running login', async () => {
    const login = new GitHubLogin(gh, () => undefined);
    login.start();
    await until(login, 'waiting');
    expect(login.cancel()).toEqual({
      status: 'idle',
      url: null,
      userCode: null,
      error: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(login.state().status).toBe('idle');
  });

  it('gives up when the code is not entered in time', async () => {
    const login = new GitHubLogin(gh, () => undefined, 200);
    login.start();
    const state = await until(login, 'failed');
    expect(state.error).toBe('the code was not entered in time (SIGTERM)');
  });

  it('reports a gh that cannot start', async () => {
    const login = new GitHubLogin(join(dir, 'missing'), () => undefined);
    login.start();
    expect((await until(login, 'failed')).error).toContain('ENOENT');
  });
});

describe('device code parsing', () => {
  const output =
    '! First copy your one-time code: 1A2B-3C4D\nOpen this URL to continue in your web browser: https://github.com/login/device\n';

  it('finds the code and the page', () => {
    expect(deviceCode(output)).toBe('1A2B-3C4D');
    expect(devicePage(output)).toBe('https://github.com/login/device');
  });

  it('finds nothing in other output', () => {
    expect(deviceCode('Logged in')).toBeNull();
    expect(devicePage('https://github.com/settings')).toBeNull();
  });
});
