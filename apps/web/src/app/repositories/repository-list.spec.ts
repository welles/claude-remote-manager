import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type {
  GitHubStatusDto,
  RepositoryDeletionPreview,
  RepositoryDto,
} from '@claude-remote-manager/shared-types';
import { words } from '../testing/text';
import { ACTIVITY_POLL_MS, RepositoryList } from './repository-list';
import { Toasts } from '../ui/toasts';

const repository = (overrides: Partial<RepositoryDto> = {}): RepositoryDto => ({
  id: 'r1',
  owner: 'acme',
  name: 'app',
  fullName: 'acme/app',
  cloneUrl: 'https://github.com/acme/app.git',
  local: false,
  github: null,
  defaultBranch: 'main',
  localPath: '/data/repos/acme/app',
  setupScript: 'npm ci',
  clonedAt: '2026-01-01T00:00:00.000Z',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  lastError: null,
  activity: null,
  clones: [
    {
      path: '/data/workspace/sessions/fix-login-abc123/acme/app',
      branch: 'claude/fix-login-abc123',
      sessionId: 's1',
      sessionTitle: 'Fix login',
      orphaned: false,
      missing: false,
    },
    {
      path: '/data/workspace/sessions/leftover/acme/app',
      branch: 'claude/leftover',
      sessionId: null,
      sessionTitle: null,
      orphaned: true,
      missing: false,
    },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

interface ListInternals {
  cloneUrl: string;
  projectName: string;
  projectGitHub: { (): unknown; set(value: unknown): void };
  addProject(): void;
  setupDraft: string;
  add(): void;
  fetch(repository: RepositoryDto): void;
  editSetup(repository: RepositoryDto): void;
  saveSetup(repository: RepositoryDto): void;
  openPublish(repository: RepositoryDto): void;
  publish(repository: RepositoryDto): void;
  publishMode: 'create' | 'attach';
  publishOwner: string;
  publishExisting: string;
  owners(): { login: string; type: string }[];
}

describe('RepositoryList', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await TestBed.configureTestingModule({
      imports: [RepositoryList],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    vi.useRealTimers();
  });

  const render = async (
    repositories: RepositoryDto[],
    strayDirectories: string[] = [],
  ) => {
    const fixture = TestBed.createComponent(RepositoryList);
    fixture.detectChanges();
    http
      .expectOne('/api/repositories')
      .flush({ repositories, strayDirectories });
    fixture.detectChanges();
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const all = (testId: string) =>
      [...element.querySelectorAll(`[data-testid="${testId}"]`)].map((node) =>
        words(node),
      );
    const list = fixture.componentInstance as unknown as ListInternals;
    return { fixture, element, all, list };
  };

  it('shows repositories with default branch, setup script and session clones', async () => {
    const { all } = await render(
      [
        repository(),
        repository({
          id: 'p1',
          owner: 'local',
          name: 'tool',
          fullName: 'local/tool',
          cloneUrl: null,
          local: true,
          localPath: '/data/workspace/repos/local/tool',
          setupScript: null,
          clones: [],
        }),
      ],
      ['/data/workspace/scratch/old'],
    );

    expect(all('repository')[0]).toContain('acme/app');
    expect(all('repository')[0]).toContain('Default branch main');
    expect(all('setup-script')).toEqual(['npm ci']);
    expect(all('clone')).toEqual([
      'Fix login claude/fix-login-abc123 /data/workspace/sessions/fix-login-abc123/acme/app',
      'leftover Orphaned claude/leftover /data/workspace/sessions/leftover/acme/app',
    ]);
    expect(all('repository')[1]).toContain(
      'Local project no remote · /data/workspace/repos/local/tool',
    );
    expect(all('stray')).toEqual(['/data/workspace/scratch/old']);
  });

  it('adds a repository and polls while it is cloned', async () => {
    const { fixture, list, all } = await render([]);
    list.cloneUrl = ' https://github.com/acme/app.git ';
    list.add();
    const request = http.expectOne({
      method: 'POST',
      url: '/api/repositories',
    });
    expect(request.request.body).toEqual({
      cloneUrl: 'https://github.com/acme/app.git',
    });
    request.flush(
      repository({
        activity: 'cloning',
        clonedAt: null,
        defaultBranch: null,
        clones: [],
      }),
    );
    fixture.detectChanges();
    expect(all('activity')).toEqual(['Cloning…']);
    expect(list.cloneUrl).toBe('');

    vi.advanceTimersByTime(ACTIVITY_POLL_MS);
    http.expectOne('/api/repositories').flush({
      repositories: [repository({ clones: [] })],
      strayDirectories: [],
    });
    fixture.detectChanges();
    expect(all('activity')).toEqual([]);
    // Nothing runs any more: no further polling.
    vi.advanceTimersByTime(ACTIVITY_POLL_MS * 2);
    http.expectNone('/api/repositories');
  });

  it('shows why a repository could not be added', async () => {
    const { fixture, list, all } = await render([]);
    list.cloneUrl = 'http://example.com/a/b';
    list.add();
    http.expectOne({ method: 'POST', url: '/api/repositories' }).flush(
      {
        message: 'Unsupported protocol http; use https, ssh or a local path',
      },
      { status: 400, statusText: 'Bad Request' },
    );
    fixture.detectChanges();
    expect(all('add-error')).toEqual([
      'Unsupported protocol http; use https, ssh or a local path',
    ]);
  });

  it('edits the setup script and starts fetches', async () => {
    const current = repository();
    const { fixture, list, all } = await render([current]);
    list.editSetup(current);
    fixture.detectChanges();
    expect(all('setup-input')).toHaveLength(1);
    list.setupDraft = 'npm ci\nnpm run build';
    list.saveSetup(current);
    const patch = http.expectOne({
      method: 'PATCH',
      url: '/api/repositories/r1',
    });
    expect(patch.request.body).toEqual({
      setupScript: 'npm ci\nnpm run build',
    });
    patch.flush(repository({ setupScript: 'npm ci\nnpm run build' }));
    fixture.detectChanges();
    expect(all('setup-input')).toHaveLength(0);
    expect(all('setup-script')).toEqual(['npm ci npm run build']);
    expect(TestBed.inject(Toasts).all()).toMatchObject([
      { title: 'Setup script of acme/app saved' },
    ]);

    // Emptied: removed, and new clones get no setup.
    list.editSetup(current);
    list.setupDraft = '  ';
    list.saveSetup(current);
    const removal = http.expectOne({
      method: 'PATCH',
      url: '/api/repositories/r1',
    });
    expect(removal.request.body).toEqual({ setupScript: null });
    removal.flush(repository({ setupScript: null }));
    expect(TestBed.inject(Toasts).all().at(-1)).toMatchObject({
      title: 'Setup script of acme/app removed',
      lines: ['New session clones get no setup.'],
    });

    list.fetch(current);
    http
      .expectOne({ method: 'POST', url: '/api/repositories/r1/fetch' })
      .flush(repository({ activity: 'fetching' }));
    fixture.detectChanges();
    expect(all('activity')).toEqual(['Fetching…']);
    vi.advanceTimersByTime(ACTIVITY_POLL_MS);
    http.expectOne('/api/repositories').flush({
      repositories: [repository({ lastError: 'git fetch failed: offline' })],
      strayDirectories: [],
    });
    fixture.detectChanges();
    expect(all('repository-error')).toEqual(['git fetch failed: offline']);
  });

  it('creates local projects', async () => {
    const { list } = await render([]);
    list.projectName = ' my-tool ';
    list.addProject();
    const request = http.expectOne({
      method: 'POST',
      url: '/api/repositories',
    });
    expect(request.request.body).toEqual({ projectName: 'my-tool' });
    request.flush(
      repository({
        id: 'p1',
        fullName: 'local/my-tool',
        cloneUrl: null,
        local: true,
        clones: [],
      }),
    );
    expect(list.projectName).toBe('');
    vi.advanceTimersByTime(ACTIVITY_POLL_MS);
    http.expectOne('/api/repositories').flush({
      repositories: [],
      strayDirectories: [],
    });
  });

  it('creates projects in a new GitHub repository', async () => {
    const { list } = await render([]);
    list.projectName = 'my-tool';
    // The account is not known yet.
    list.projectGitHub.set({ owner: '' });
    list.addProject();
    list.projectGitHub.set({ owner: 'acme', private: false });
    list.addProject();
    const request = http.expectOne({
      method: 'POST',
      url: '/api/repositories',
    });
    expect(request.request.body).toEqual({
      projectName: 'my-tool',
      github: { owner: 'acme', private: false },
    });
    request.flush(repository({ id: 'p1', fullName: 'acme/my-tool' }));
    expect(list.projectGitHub()).toBeNull();
    vi.advanceTimersByTime(ACTIVITY_POLL_MS);
    http.expectOne('/api/repositories').flush({
      repositories: [],
      strayDirectories: [],
    });
  });

  describe('putting a local project on GitHub', () => {
    const project = () =>
      repository({
        id: 'p1',
        owner: 'local',
        name: 'tool',
        fullName: 'local/tool',
        cloneUrl: null,
        local: true,
        clones: [],
      });
    const status = (
      accounts: [string, 'User' | 'Organization'][],
      overrides: Partial<GitHubStatusDto> = {},
    ): GitHubStatusDto => ({
      configured: true,
      problem: null,
      login: accounts[0]?.[0] ?? null,
      scopes: ['repo', 'read:org'],
      missingScopes: [],
      accounts: accounts.map(([login, type]) => ({ login, type })),
      repositoryCount: 1,
      error: null,
      ...overrides,
    });

    it('offers the personal account first, then organizations, for a new repository', async () => {
      const { list, fixture, element } = await render([project()]);
      list.openPublish(project());
      http.expectOne('/api/github/status').flush(
        status([
          ['alice', 'User'],
          ['acme', 'Organization'],
        ]),
      );
      fixture.detectChanges();
      expect(list.owners().map((owner) => owner.login)).toEqual([
        'alice',
        'acme',
      ]);
      expect(list.publishMode).toBe('create');
      expect(list.publishOwner).toBe('alice');
      expect(words(element)).toContain('Account');
      expect(element.querySelector('[data-testid="attach-hint"]')).toBeNull();
      list.publish(project());
      const request = http.expectOne('/api/repositories/p1/github');
      expect(request.request.body).toEqual({
        mode: 'create',
        owner: 'alice',
        name: 'tool',
        private: true,
      });
      request.flush(project());
    });

    it('creates the repository in a chosen organization', async () => {
      const { list } = await render([project()]);
      list.openPublish(project());
      http.expectOne('/api/github/status').flush(
        status([
          ['alice', 'User'],
          ['acme', 'Organization'],
        ]),
      );
      list.publishOwner = 'acme';
      list.publish(project());
      const request = http.expectOne('/api/repositories/p1/github');
      expect(request.request.body).toMatchObject({
        mode: 'create',
        owner: 'acme',
      });
      request.flush(project());
    });

    it("shows GitHub's problem and offers only attaching without accounts", async () => {
      const { list, fixture, element } = await render([project()]);
      list.openPublish(project());
      http
        .expectOne('/api/github/status')
        .flush(status([], { problem: 'gh is not logged in' }));
      fixture.detectChanges();
      expect(list.publishMode).toBe('attach');
      expect(words(element)).toContain('gh is not logged in');
    });

    it('says when GitHub is off', async () => {
      const { list, fixture, element } = await render([project()]);
      list.openPublish(project());
      http
        .expectOne('/api/github/status')
        .flush(status([], { configured: false }));
      fixture.detectChanges();
      expect(words(element)).toContain('GitHub is off');
    });

    it('attaches an existing repository the account can access', async () => {
      const { list } = await render([project()]);
      list.openPublish(project());
      http.expectOne('/api/github/status').flush(status([['alice', 'User']]));
      list.publishMode = 'attach';
      list.publishExisting = 'alice/tool';
      list.publish(project());
      http
        .expectOne((request) => request.url === '/api/github/repositories')
        .flush({
          repositories: [{ id: 7, fullName: 'alice/tool' }],
          total: 1,
          page: 1,
          perPage: 100,
          fetchedAt: '',
        });
      const attach = http.expectOne('/api/repositories/p1/github');
      expect(attach.request.body).toEqual({
        mode: 'attach',
        githubRepositoryId: 7,
      });
      attach.flush(project());
    });

    it('says when the repository to attach is not accessible', async () => {
      const { list, fixture, element } = await render([project()]);
      list.openPublish(project());
      http.expectOne('/api/github/status').flush(status([['alice', 'User']]));
      list.publishMode = 'attach';
      list.publishExisting = 'bob/tool';
      list.publish(project());
      http
        .expectOne((request) => request.url === '/api/github/repositories')
        .flush({
          repositories: [],
          total: 0,
          page: 1,
          perPage: 100,
          fetchedAt: '',
        });
      fixture.detectChanges();
      expect(words(element)).toContain(
        'bob/tool is not accessible to your GitHub account',
      );
    });
  });

  describe('deleting a local project', () => {
    const project = repository({
      id: 'p1',
      owner: 'local',
      name: 'tool',
      fullName: 'local/tool',
      cloneUrl: null,
      local: true,
      clones: [],
    });
    const open = async (preview: Partial<RepositoryDeletionPreview>) => {
      const fixture = TestBed.createComponent(RepositoryList);
      fixture.detectChanges();
      http
        .expectOne('/api/repositories')
        .flush({ repositories: [repository(), project], strayDirectories: [] });
      await fixture.whenStable();
      const element = fixture.nativeElement as HTMLElement;
      const all = (testId: string) => [
        ...element.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
      ];
      // Only local projects offer it.
      expect(all('delete-project')).toHaveLength(1);
      all('delete-project')[0].click();
      http.expectOne('/api/repositories/p1/deletion').flush({
        repositoryId: 'p1',
        blocked: null,
        sessions: [],
        branches: ['main', 'next'],
        bytes: 2048,
        ...preview,
      });
      await fixture.whenStable();
      return { fixture, element, all };
    };

    it('deletes it after the loss was accepted', async () => {
      const { fixture, element, all } = await open({});
      expect(words(all('delete-project-branches')[0])).toBe('main next');
      const confirm = all('delete-project-confirm')[0] as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      element
        .querySelector<HTMLElement>(
          '[data-testid="delete-project-accept"] input',
        )
        ?.click();
      await fixture.whenStable();
      confirm.click();
      const request = http.expectOne('/api/repositories/p1/delete');
      expect(request.request.body).toEqual({ confirm: true });
      request.flush(null);
      http
        .expectOne('/api/repositories')
        .flush({ repositories: [repository()], strayDirectories: [] });
      await fixture.whenStable();
      expect(all('repository')).toHaveLength(1);
      expect(TestBed.inject(Toasts).all()).toMatchObject([
        { title: 'local/tool deleted' },
      ]);
    });

    it('lists the sessions to delete first', async () => {
      const { all } = await open({
        blocked: '1 session uses the project',
        sessions: [{ id: 's9', title: 'Old work', archived: true }],
      });
      expect(words(all('delete-project-sessions')[0])).toBe(
        'Old work (archived)',
      );
      expect(all('delete-project-accept')).toEqual([]);
      expect(
        (all('delete-project-confirm')[0] as HTMLButtonElement).disabled,
      ).toBe(true);
    });
  });
});
