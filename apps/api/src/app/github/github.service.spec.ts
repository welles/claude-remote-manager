import type { Logger } from '@nestjs/common';
import { APP_MARKER } from './app-marker';
import {
  GitHubNotConfiguredError,
  GitHubRateLimitError,
} from './github-errors';
import { GitHubHttp } from './github-http';
import {
  GitHubService,
  githubFullName,
  LIST_CACHE_MS,
  mergeConflict,
  missingScopes,
} from './github.service';
import { GitHubToken } from './github-token';
import { FAKE_TOKEN, FakeGitHub } from './testing/fake-github';

describe('GitHubService', () => {
  let github: FakeGitHub;

  beforeEach(() => {
    github = new FakeGitHub();
  });

  it('reports that GitHub is off', async () => {
    const service = new GitHubService(null, new GitHubHttp(github.fetch));
    expect(service.configured).toBe(false);
    expect(await service.status()).toEqual({
      configured: false,
      problem: 'GitHub is off',
      login: null,
      scopes: null,
      missingScopes: [],
      accounts: [],
      repositoryCount: null,
      error: null,
    });
    expect(() => service.listing()).toThrow('GitHub is off');
    await expect(service.token()).rejects.toThrow('GitHub is off');
    expect(github.requests).toHaveLength(0);
  });

  it("uses the owner's token for every request", async () => {
    github.addRepository('alice', 'app');
    expect(await github.service.token()).toBe(FAKE_TOKEN);
    await github.service.listing();
    await github.service.accounts();
    expect(github.requests.length).toBeGreaterThan(0);
    expect(github.requests.every((request) => request.auth === 'owner')).toBe(
      true,
    );
    // Read once, then cached.
    expect(github.tokenReads).toBe(1);
  });

  describe('accounts', () => {
    it("reads the owner's login, scopes and organizations", async () => {
      github.addOrganization('zeta-org');
      github.addOrganization('Acme');
      github.scopes = 'repo, workflow,read:org';
      expect(await github.service.accounts()).toEqual({
        login: 'alice',
        scopes: ['repo', 'workflow', 'read:org'],
        accounts: [
          { login: 'alice', type: 'User' },
          { login: 'Acme', type: 'Organization' },
          { login: 'zeta-org', type: 'Organization' },
        ],
      });
    });

    it('reports no scopes when GitHub sends no header (fine-grained token)', async () => {
      github.scopes = null;
      expect((await github.service.accounts()).scopes).toBeNull();
    });

    it('reads all pages of organizations', async () => {
      github.pageSize = 2;
      for (const org of ['a', 'b', 'c']) {
        github.addOrganization(org);
      }
      expect(
        (await github.service.accounts()).accounts.map(
          (account) => account.login,
        ),
      ).toEqual(['alice', 'a', 'b', 'c']);
      expect(github.requestsTo('GET', /^\/user\/orgs$/)).toHaveLength(2);
    });

    it('caches the accounts briefly, and not a failure', async () => {
      let now = 1_000_000;
      const service = new GitHubService(github.tokens, github.http, () => now);
      await service.accounts();
      await service.accounts();
      expect(github.requestsTo('GET', /^\/user$/)).toHaveLength(1);
      now += LIST_CACHE_MS + 1;
      await service.accounts();
      expect(github.requestsTo('GET', /^\/user$/)).toHaveLength(2);
      await service.accounts(true);
      expect(github.requestsTo('GET', /^\/user$/)).toHaveLength(3);

      github.intercept = (request) =>
        request.path === '/user'
          ? new Response(JSON.stringify({ message: 'Server Error' }), {
              status: 500,
            })
          : undefined;
      await expect(service.accounts(true)).rejects.toThrow();
      github.intercept = null;
      expect((await service.accounts()).login).toBe('alice');
    });
  });

  describe('listing', () => {
    it('lists every repository the owner can access, page by page', async () => {
      github.pageSize = 2;
      for (const name of ['zeta', 'alpha', 'beta']) {
        github.addRepository('alice', name);
      }
      github.addRepository('acme', 'Gamma', {
        private: false,
        description: 'A tool',
        archived: true,
      });
      const listing = await github.service.listing();
      expect(
        listing.repositories.map((repository) => repository.fullName),
      ).toEqual(['acme/Gamma', 'alice/alpha', 'alice/beta', 'alice/zeta']);
      expect(listing.repositories[0]).toEqual({
        id: expect.any(Number),
        owner: 'acme',
        name: 'Gamma',
        fullName: 'acme/Gamma',
        private: false,
        archived: true,
        defaultBranch: 'main',
        description: 'A tool',
        pushedAt: '2026-01-01T00:00:00Z',
        htmlUrl: 'https://github.com/acme/Gamma',
      });
      const requests = github.requestsTo('GET', /^\/user\/repos$/);
      expect(requests).toHaveLength(2);
      expect(requests[0].query.get('affiliation')).toBe(
        'owner,collaborator,organization_member',
      );
    });

    it('lists a repository GitHub returns twice once', async () => {
      const repository = github.addRepository('alice', 'app');
      github.repositories.push(repository);
      expect((await github.service.listing()).repositories).toHaveLength(1);
    });

    it('caches the listing briefly', async () => {
      github.addRepository('alice', 'one');
      await github.service.listing();
      await github.service.listing();
      expect(github.requestsTo('GET', /^\/user\/repos$/)).toHaveLength(1);
      await github.service.listing(true);
      expect(github.requestsTo('GET', /^\/user\/repos$/)).toHaveLength(2);
    });

    it('finds a repository by ID, reading GitHub again for a new one', async () => {
      github.addRepository('alice', 'one');
      await github.service.listing();
      const created = github.addRepository('alice', 'two');
      expect(await github.service.findRepository(created.id)).toMatchObject({
        fullName: 'alice/two',
      });
      expect(await github.service.findRepository(1)).toBeNull();
    });
  });

  describe('status', () => {
    it("reports the owner's login, scopes, accounts and repositories", async () => {
      github.addOrganization('acme');
      github.addRepository('alice', 'app');
      github.addRepository('acme', 'tool');
      github.scopes = 'repo, gist';
      expect(await github.service.status()).toEqual({
        configured: true,
        problem: null,
        login: 'alice',
        scopes: ['repo', 'gist'],
        missingScopes: ['workflow', 'read:org'],
        accounts: [
          { login: 'alice', type: 'User' },
          { login: 'acme', type: 'Organization' },
        ],
        repositoryCount: 2,
        error: null,
      });
    });

    it('reports a failing `gh` as the problem', async () => {
      const service = new GitHubService(
        new GitHubToken(() =>
          Promise.reject(
            new GitHubNotConfiguredError(
              '`gh auth token` failed (not logged in)',
            ),
          ),
        ),
        github.http,
      );
      expect(await service.status()).toMatchObject({
        configured: true,
        problem: expect.stringContaining('not logged in'),
        login: null,
        error: null,
      });
      expect(github.requests).toHaveLength(0);
    });

    it('reports a refused token as an error', async () => {
      github.acceptedToken = 'another';
      expect(await github.service.status()).toMatchObject({
        configured: true,
        problem: null,
        login: null,
        error: expect.stringContaining('Bad credentials'),
      });
    });

    it('reads the token and GitHub again on refresh', async () => {
      github.addRepository('alice', 'one');
      expect((await github.service.status()).repositoryCount).toBe(1);
      github.addRepository('alice', 'two');
      github.ownerToken = 'gho_new';
      github.acceptedToken = 'gho_new';
      // Cached without refresh (the cached token still works for the cache).
      expect((await github.service.status()).repositoryCount).toBe(1);
      expect(github.tokenReads).toBe(1);
      expect((await github.service.status(true)).repositoryCount).toBe(2);
      expect(github.tokenReads).toBe(2);
    });

    it('reads the token again after GitHub refused it (a new gh login)', async () => {
      expect((await github.service.accounts()).login).toBe('alice');
      expect(github.tokenReads).toBe(1);
      github.ownerToken = 'gho_new';
      github.acceptedToken = 'gho_new';
      await expect(github.service.accounts(true)).rejects.toThrow();
      expect((await github.service.accounts(true)).login).toBe('alice');
      expect(github.tokenReads).toBe(2);
    });

    it('shows rate limits instead of failing', async () => {
      github.intercept = () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
          },
        });
      const status = await github.service.status();
      expect(status.error).toContain('rate limit');
      await expect(github.service.listing()).rejects.toBeInstanceOf(
        GitHubRateLimitError,
      );
    });
  });

  describe('at startup', () => {
    const warnings = (service: GitHubService) => {
      const logged: string[] = [];
      const logger = (service as unknown as { logger: Logger }).logger;
      jest.spyOn(logger, 'log').mockImplementation(() => undefined);
      jest.spyOn(logger, 'warn').mockImplementation((message: unknown) => {
        logged.push(String(message));
      });
      return logged;
    };
    afterEach(() => jest.restoreAllMocks());

    it('warns about missing scopes', async () => {
      github.scopes = 'repo';
      const logged = warnings(github.service);
      github.service.onApplicationBootstrap();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(logged).toEqual([
        expect.stringContaining('gh auth refresh -s workflow,read:org'),
      ]);
    });

    it('warns without failing when GitHub refuses, and asks nothing when off', async () => {
      github.acceptedToken = 'another';
      const logged = warnings(github.service);
      github.service.onApplicationBootstrap();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(logged).toEqual([expect.stringContaining('GitHub is not usable')]);

      const off = new GitHubService(null, github.http);
      const before = github.requests.length;
      off.onApplicationBootstrap();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(github.requests).toHaveLength(before);
    });
  });

  it('creates pull requests and finds existing ones', async () => {
    github.addRepository('alice', 'app');
    const input = {
      title: 'Fix',
      body: 'Body',
      head: 'claude/x',
      base: 'main',
    };
    const created = await github.service.createPullRequest('alice/app', input);
    expect(created).toMatchObject({
      number: 1,
      state: 'open',
      existing: false,
      headBranch: 'claude/x',
      baseBranch: 'main',
      url: 'https://github.com/alice/app/pull/1',
    });
    const again = await github.service.createPullRequest('alice/app', input);
    expect(again).toMatchObject({ number: 1, existing: true });
  });

  it('explains a missing head branch', async () => {
    github.addRepository('alice', 'app');
    github.headExists = () => false;
    await expect(
      github.service.createPullRequest('alice/app', {
        title: 't',
        body: '',
        head: 'claude/x',
        base: 'main',
      }),
    ).rejects.toThrow('push it first');
  });

  it('marks replies to review comments as written by the app', async () => {
    const repository = github.addRepository('alice', 'app');
    await github.service.createPullRequest('alice/app', {
      title: 't',
      body: '',
      head: 'claude/x',
      base: 'main',
    });
    github.reviewThreads.set(`${repository.id}#1`, [
      {
        commentIds: [5],
        resolved: false,
        author: 'bob',
        body: 'Fix this',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ]);
    await github.service.replyToReviewComment('alice/app', 1, 5, 'Done.');
    expect(github.reviewReplies[0].body).toBe(`Done.\n\n${APP_MARKER}`);
    // The app's own reply does not count as feedback in the thread.
    const thread = await github.service.findReviewThread('alice/app', 1, 5);
    expect(thread?.lastOtherCommentAt).toEqual(
      new Date('2026-01-01T00:00:00Z'),
    );
  });

  it("counts the owner's own replies without the marker in a thread", async () => {
    const repository = github.addRepository('alice', 'app');
    await github.service.createPullRequest('alice/app', {
      title: 't',
      body: '',
      head: 'claude/x',
      base: 'main',
    });
    github.reviewThreads.set(`${repository.id}#1`, [
      {
        commentIds: [5, 6, 7],
        replyDates: ['2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'],
        replyBodies: ['Please also fix that', withMarker('Done.')],
        appCommentIds: [6, 7],
        resolved: false,
        author: 'bob',
        body: 'Fix this',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ]);
    const thread = await github.service.findReviewThread('alice/app', 1, 5);
    expect(thread?.lastOtherCommentAt).toEqual(
      new Date('2026-01-02T00:00:00Z'),
    );
  });

  describe('createRepository', () => {
    it("creates a repository in the owner's own account", async () => {
      const created = await github.service.createRepository({
        owner: 'Alice',
        name: 'new-tool',
        private: true,
        description: 'Tools',
      });
      expect(created).toEqual({
        id: expect.any(Number),
        owner: 'alice',
        name: 'new-tool',
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/alice/new-tool',
      });
      const [request] = github.requestsTo('POST', /^\/user\/repos$/);
      expect(request.body).toEqual({
        name: 'new-tool',
        private: true,
        description: 'Tools',
        auto_init: false,
      });
      expect(github.repositories).toEqual([
        expect.objectContaining({ owner: 'alice', name: 'new-tool' }),
      ]);
    });

    it('creates a repository in an organization', async () => {
      github.addOrganization('acme');
      const created = await github.service.createRepository({
        owner: 'acme',
        name: 'tool',
        private: false,
        description: null,
      });
      expect(created).toMatchObject({ owner: 'acme', name: 'tool' });
      const [request] = github.requestsTo('POST', /^\/orgs\/acme\/repos$/);
      expect(request.body).toEqual({
        name: 'tool',
        private: false,
        auto_init: false,
      });
      expect(github.repositories[0].private).toBe(false);
    });

    it('reads the listing again after creating', async () => {
      await github.service.listing();
      await github.service.createRepository({
        owner: 'alice',
        name: 'new',
        private: true,
        description: null,
      });
      expect(
        (await github.service.listing()).repositories.map(
          (repository) => repository.fullName,
        ),
      ).toEqual(['alice/new']);
    });

    it("passes GitHub's refusal on", async () => {
      github.addRepository('alice', 'taken');
      await expect(
        github.service.createRepository({
          owner: 'alice',
          name: 'taken',
          private: true,
          description: null,
        }),
      ).rejects.toThrow('already exists');
      await expect(
        github.service.createRepository({
          owner: 'stranger',
          name: 'x',
          private: true,
          description: null,
        }),
      ).rejects.toMatchObject({ githubStatus: 404 });
    });
  });

  it('parses GitHub clone URLs', () => {
    expect(githubFullName('https://github.com/acme/app.git')).toBe('acme/app');
    expect(githubFullName('https://GitHub.com/acme/app')).toBe('acme/app');
    expect(githubFullName('git@github.com:acme/app.git')).toBeNull();
    expect(githubFullName('https://gitlab.com/acme/app.git')).toBeNull();
    expect(githubFullName(null)).toBeNull();
  });
});

function withMarker(body: string): string {
  return `${body}\n\n${APP_MARKER}`;
}

describe('missingScopes', () => {
  it.each([
    [['repo', 'workflow', 'read:org'], []],
    [['repo', 'workflow', 'read:org', 'gist'], []],
    [['repo'], ['workflow', 'read:org']],
    [[], ['repo', 'workflow', 'read:org']],
    [['repo', 'workflow', 'admin:org'], []],
    [['repo', 'workflow', 'write:org'], []],
    [['public_repo', 'workflow', 'read:org'], ['repo']],
  ])('finds in %o missing %o', (scopes, expected) => {
    expect(missingScopes(scopes)).toEqual(expected);
  });

  it('reports nothing missing without scopes (fine-grained token)', () => {
    expect(missingScopes(null)).toEqual([]);
  });
});

describe('mergeConflict', () => {
  it.each([
    [{ state: 'open', mergeable: false, mergeable_state: 'dirty' }, true],
    [{ state: 'open', mergeable: false, mergeable_state: 'draft' }, true],
    [{ state: 'open', mergeable: true, mergeable_state: 'blocked' }, false],
    [{ state: 'open', mergeable: true, mergeable_state: 'behind' }, false],
    [{ state: 'open', mergeable: null, mergeable_state: 'unknown' }, null],
    [{ state: 'open', mergeable: false, mergeable_state: 'unknown' }, null],
    [{ state: 'open' }, null],
    [{ state: 'closed', mergeable: false, mergeable_state: 'dirty' }, null],
  ])('reads %o as %s', (raw, expected) => {
    expect(mergeConflict(raw)).toBe(expected);
  });
});
