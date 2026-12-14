import type {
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
