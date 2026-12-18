import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  GitHubLoginDto,
  GitHubRepositoryListResponse,
  GitHubStatusDto,
} from '@claude-remote-manager/shared-types';
import { rawRequest, startTestApp, type TestApp } from '../testing/test-app';
import { GITHUB_FETCH } from './github-http';
import { GitHubToken } from './github-token';
import { FakeGitHub } from './testing/fake-github';

describe('GitHub REST API', () => {
  let app: TestApp | undefined;
  afterEach(() => app?.close());

  it('works without GitHub configuration and says so', async () => {
    app = await startTestApp();
    const status = await rawRequest(app.port, 'GET', '/api/github/status');
    expect(status.status).toBe(200);
    expect(status.json<GitHubStatusDto>()).toMatchObject({
      configured: false,
      problem: 'GitHub is off',
    });
    const list = await rawRequest(app.port, 'GET', '/api/github/repositories');
    expect(list.status).toBe(503);
    expect(list.json<{ message: string }>().message).toContain('GitHub is off');
  });

  it('refuses a login from the UI without GitHub', async () => {
    app = await startTestApp();
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      const response = await rawRequest(app.port, method, '/api/github/login');
      expect(response.status).toBe(409);
      expect(response.json<{ message: string }>().message).toBe(
        'GitHub is off',
      );
    }
  });

  it('runs the login from the UI with GitHub on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-gh-controller-'));
    try {
      const gh = join(dir, 'gh');
      writeFileSync(
        gh,
        `#!/bin/sh
echo "! First copy your one-time code: AB12-CD34" >&2
echo "Open this URL to continue in your web browser: https://github.com/login/device" >&2
exec sleep 30
`,
      );
      chmodSync(gh, 0o755);
      const github = new FakeGitHub();
      app = await startTestApp(
        { github: { ghExecutable: gh } },
        {
          configure: (builder) =>
            builder
              .overrideProvider(GITHUB_FETCH)
              .useValue(github.fetch)
              .overrideProvider(GitHubToken)
              .useValue(github.tokens),
        },
      );
      const get = async () =>
        (
          await rawRequest(app?.port ?? 0, 'GET', '/api/github/login')
        ).json<GitHubLoginDto>();
      expect((await get()).status).toBe('idle');
      const started = await rawRequest(app.port, 'POST', '/api/github/login');
      expect(started.status).toBe(201);
      let state = await get();
      for (let i = 0; i < 100 && state.status !== 'waiting'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        state = await get();
      }
      expect(state).toMatchObject({ status: 'waiting', userCode: 'AB12-CD34' });
      const cancelled = await rawRequest(
        app.port,
        'DELETE',
        '/api/github/login',
      );
      expect(cancelled.json<GitHubLoginDto>().status).toBe('idle');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows the owner's account and repositories", async () => {
    const github = new FakeGitHub();
    github.addOrganization('acme');
    github.addRepository('alice', 'app');
    github.addRepository('acme', 'tool');
    app = await startTestApp(
      {},
      {
        configure: (builder) =>
          builder
            .overrideProvider(GITHUB_FETCH)
            .useValue(github.fetch)
            .overrideProvider(GitHubToken)
            .useValue(github.tokens),
      },
    );
    const status = (
      await rawRequest(app.port, 'GET', '/api/github/status')
    ).json<GitHubStatusDto>();
    expect(status).toMatchObject({
      configured: true,
      problem: null,
      login: 'alice',
      missingScopes: [],
      accounts: [
        { login: 'alice', type: 'User' },
        { login: 'acme', type: 'Organization' },
      ],
      repositoryCount: 2,
      error: null,
    });
    const list = (
      await rawRequest(
        app.port,
        'GET',
        '/api/github/repositories?query=tool&perPage=5',
      )
    ).json<GitHubRepositoryListResponse>();
    expect(list).toMatchObject({ total: 1, perPage: 5 });
    expect(list.repositories[0].fullName).toBe('acme/tool');
    expect(
      (await rawRequest(app.port, 'GET', '/api/github/repositories?page=0'))
        .status,
    ).toBe(400);
  });
});
