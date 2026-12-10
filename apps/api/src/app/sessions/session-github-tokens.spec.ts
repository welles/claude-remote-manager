import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Authenticator } from '../auth/authenticator';
import type { ProcessIsolation } from '../common/process-isolation';
import { GitService } from '../git/git.service';
import { git } from '../git/testing/git-fixtures';
import { GitHubAppCredentials } from '../github/github-app-credentials';
import { GITHUB_FETCH } from '../github/github-http';
import { FakeGitHub, type FakeRepository } from '../github/testing/fake-github';
import { RepositoryRepository } from '../repositories/repository.repository';
import { startTestApp, type TestApp } from '../testing/test-app';
import {
  GITHUB_HELPER_SCRIPT,
  githubHelperCommand,
} from './session-agent-support';
import { GH_PERMISSIONS } from './session-github-tokens.service';
import { SessionGitHubTokensService } from './session-github-tokens.service';
import { SessionRepository } from './session.repository';
import { SessionTokens } from './session-tokens';

const SESSION = '5b2c1d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const OTHER = '6c3d2e4f-5a6b-4c7d-9e8f-0a1b2c3d4e5f';
const SESSION_UID = 64_001;
const REPO_APP = 'a1b2c3d4-0000-4000-8000-000000000001';
const REPO_LIB = 'a1b2c3d4-0000-4000-8000-000000000002';
const REPO_OTHER = 'a1b2c3d4-0000-4000-8000-000000000003';

function baseEnv(env: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: process.env['HOME'] ?? '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    ...env,
  };
}

/** Runs the helper's `gh-token` mode like the wrapper docker/gh. */
function ghToken(
  cwd: string,
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const [node, script] = githubHelperCommand()
    .slice(1)
    .split(' ')
    .map((part) => part.replace(/^'|'$/g, ''));
  return new Promise((resolve) => {
    execFile(
      node,
      [script, 'gh-token'],
      { cwd, env: baseEnv(env) },
      (error, stdout, stderr) =>
        resolve({
          stdout,
          stderr,
          code: error ? Number(error.code ?? 1) : 0,
        }),
    );
  });
}

describe('GitHub tokens for session processes', () => {
  let app: TestApp;
  let github: FakeGitHub;
  let repoApp: FakeRepository;
  let repoLib: FakeRepository;
  let clone: string;
  let env: Record<string, string>;
  let peerUid: number | null;

  beforeEach(async () => {
    peerUid = SESSION_UID;
    github = new FakeGitHub();
    const alice = github.addInstallation('alice');
    const bob = github.addInstallation('bob');
    repoApp = github.addRepository(alice, 'app');
    repoLib = github.addRepository(bob, 'lib');
    const repoOther = github.addRepository(alice, 'other');
    const isolation: ProcessIsolation = {
      mode: 'separate-users',
      sessionUser: {
        name: 'claude',
        uid: SESSION_UID,
        gid: SESSION_UID,
        home: '/home/claude',
      },
    };
    app = await startTestApp(
      {},
      {
        configure: (builder) =>
          builder
            .overrideProvider(GITHUB_FETCH)
            .useValue(github.fetch)
            .overrideProvider(GitHubAppCredentials)
            .useValue(github.credentials)
            .overrideProvider(Authenticator)
            .useValue(
              new Authenticator({ mode: 'none' }, isolation, null, () =>
                peerUid === null ? null : { uid: peerUid, inode: 1 },
              ),
            ),
      },
    );
    const repositories = app.app.get(RepositoryRepository);
    const sessions = app.app.get(SessionRepository);
    for (const [id, owner, repository, installation] of [
      [REPO_APP, 'alice', repoApp, alice],
      [REPO_LIB, 'bob', repoLib, bob],
      [REPO_OTHER, 'alice', repoOther, alice],
    ] as const) {
      repositories.create({
        id,
        owner,
        name: repository.name,
        cloneUrl: `https://github.com/${owner}/${repository.name}.git`,
        localPath: join(app.dir, 'repos', owner, repository.name),
        setupScript: null,
        githubRepositoryId: repository.id,
        githubInstallationId: installation.id,
      });
    }
    clone = join(app.dir, 'sessions', 's', 'alice', 'app');
    const libClone = join(app.dir, 'sessions', 's', 'bob', 'lib');
    for (const path of [clone, libClone]) {
      await mkdir(path, { recursive: true });
      await git(path, 'init', '--quiet', '--initial-branch=claude/s');
    }
    await git(
      clone,
      'remote',
      'add',
      'origin',
      'https://github.com/alice/app.git',
    );
    await git(
      libClone,
      'remote',
      'add',
      'origin',
      'git@github.com:bob/lib.git',
    );
    const directory = (path: string, repositoryId: string) => ({
      path,
      kind: 'clone' as const,
      repositoryId,
      branch: 'claude/s',
      baseBranch: 'main',
      state: 'ready' as const,
      setupStatus: 'none' as const,
    });
    const session = (id: string, directories: ReturnType<typeof directory>[]) =>
      sessions.create({
        id,
        title: null,
        model: null,
        permissionMode: 'default',
        status: 'waiting',
        slug: id.slice(0, 8),
        pendingMessage: null,
        directories,
      });
    session(SESSION, [
      directory(clone, REPO_APP),
      directory(libClone, REPO_LIB),
    ]);
    session(OTHER, [
      directory(join(app.dir, 'sessions', 'o', 'alice', 'other'), REPO_OTHER),
    ]);
    env = {
      CRM_API_URL: `http://127.0.0.1:${app.port}`,
      CRM_SESSION_TOKEN: app.app.get(SessionTokens).issue(SESSION),
    };
  });
  afterEach(() => app.close());

  const minted = (token: string | undefined) =>
    github.tokens.find((entry) => entry.token === token);

  const service = () => app.app.get(SessionGitHubTokensService);
  const access = (fullName: string, push: boolean, token?: string) =>
    service().gitAccess(
      `Bearer ${token ?? env['CRM_SESSION_TOKEN']}`,
      fullName,
      push,
    );

  it('gives the git proxy a token for exactly the repository, never to git', async () => {
    const push = await access('alice/app', true);
    expect(push).toMatchObject({ sessionId: SESSION, branches: ['claude/s'] });
    expect(minted(push.token ?? undefined)).toMatchObject({
      repositoryIds: [repoApp.id],
      permissions: { contents: 'write' },
    });
    // Reused for the next request.
    expect((await access('ALICE/app', true)).token).toBe(push.token);
    const fetch = await access('alice/app', false);
    expect(minted(fetch.token ?? undefined)?.permissions).toEqual({
      contents: 'read',
    });
  });

  it('adds workflows: write when the session branch changes workflow files', async () => {
    await mkdir(join(clone, '.github', 'workflows'), { recursive: true });
    await writeFile(
      join(clone, '.github', 'workflows', 'ci.yml'),
      'on: push\n',
    );
    await git(clone, 'add', '.');
    await git(
      clone,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'ci',
    );
    const result = await access('alice/app', true);
    expect(minted(result.token ?? undefined)?.permissions).toEqual({
      contents: 'write',
      workflows: 'write',
    });
  });

  it('refuses pushes elsewhere and unknown tokens; reads others without a token', async () => {
    await expect(access('alice/other', true)).rejects.toThrow(
      'not a GitHub repository of this session',
    );
    expect(await access('alice/other', false)).toEqual({
      sessionId: SESSION,
      token: null,
      branches: [],
    });
    await expect(access('alice/app', true, 'crm_nope')).rejects.toThrow(
      'Unknown or expired session token',
    );
    expect(github.tokens).toHaveLength(0);
  });

  it('opens the git proxy to session processes with a process token only', async () => {
    const url = `http://127.0.0.1:${app.port}/api/git/github.com/alice/app.git/info/refs?service=git-upload-pack`;
    const unknown = await fetch(url, {
      headers: { authorization: 'Bearer crm_nope' },
    });
    // 403, never 401: git would ask for credentials.
    expect(unknown.status).toBe(403);
    expect(await unknown.text()).toContain('Unknown or expired session token');
    peerUid = null;
    const outsider = await fetch(url, {
      headers: { authorization: `Bearer ${env['CRM_SESSION_TOKEN']}` },
    });
    expect(outsider.status).toBe(403);
    expect(await outsider.text()).toContain('Only processes of sessions');
    expect(github.tokens).toHaveLength(0);
  });

  it('revokes the tokens when the session’s process ends', async () => {
    const result = await access('alice/app', true);
    service().release(SESSION);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(minted(result.token ?? undefined)?.revoked).toBe(true);
    await expect(access('alice/app', true)).rejects.toThrow(
      'Unknown or expired session token',
    );
  });

  it('gives gh a read-only token for the repositories of the working directory’s installation', async () => {
    const fromApp = await ghToken(clone, env);
    expect(fromApp.code).toBe(0);
    expect(minted(fromApp.stdout)).toMatchObject({
      repositoryIds: [repoApp.id],
      permissions: GH_PERMISSIONS,
    });

    const fromLib = await ghToken(
      join(app.dir, 'sessions', 's', 'bob', 'lib'),
      env,
    );
    expect(minted(fromLib.stdout)?.repositoryIds).toEqual([repoLib.id]);
  });

  it('gives gh no token outside a session', async () => {
    const result = await ghToken(clone, { ...env, CRM_SESSION_TOKEN: '' });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('no GitHub token');
  });

  it('revokes also tokens replaced after the reuse window', async () => {
    let now = Date.now();
    service().now = () => now;
    const first = await access('alice/app', true);
    now += 11 * 60_000;
    const second = await access('alice/app', true);
    expect(second.token).not.toBe(first.token);
    service().release(SESSION);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(minted(first.token ?? undefined)?.revoked).toBe(true);
    expect(minted(second.token ?? undefined)?.revoked).toBe(true);
  });

  it('hands out nothing when the process ends while the request waits', async () => {
    const git = app.app.get(GitService);
    const original = git.localBranchCommit.bind(git);
    jest.spyOn(git, 'localBranchCommit').mockImplementation(async (...args) => {
      service().release(SESSION);
      return original(...args);
    });
    await expect(access('alice/app', true)).rejects.toThrow();
    expect(github.tokens).toHaveLength(0);
  });

  it('ships the helper script', () => {
    expect(githubHelperCommand()).toContain(GITHUB_HELPER_SCRIPT);
  });
});
