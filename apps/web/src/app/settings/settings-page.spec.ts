import { flushEngines } from '../engines/testing/engines';
import { provideHttpClient } from '@angular/common/http';
import { mainAccountList } from '../accounts/testing/accounts';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type {
  AppSettingsDto,
  GitHubLoginDto,
  GitHubStatusDto,
  HealthResponse,
  SshKeyDto,
} from '@claude-remote-manager/shared-types';
import { words } from '../testing/text';
import { notificationStatus } from './testing/notification-status';
import { displayVersion, SettingsPage } from './settings-page';

const health = (overrides: Partial<HealthResponse> = {}): HealthResponse => ({
  status: 'ok',
  version: '0.0.0',
  commit: '0123456789abcdef',
  commitTime: '2026-11-20T23:30:00Z',
  webBuild: null,
  ...overrides,
});

const status = (overrides: Partial<GitHubStatusDto> = {}): GitHubStatusDto => ({
  configured: true,
  problem: null,
  login: 'alice',
  scopes: ['repo', 'read:org', 'workflow'],
  missingScopes: [],
  accounts: [
    { login: 'alice', type: 'User' },
    { login: 'acme', type: 'Organization' },
    { login: 'other', type: 'Organization' },
  ],
  repositoryCount: 15,
  error: null,
  ...overrides,
});

const noKey: SshKeyDto = {
  path: '/home/claude/.ssh/id_ed25519',
  exists: false,
  publicKey: null,
  fingerprint: null,
  onGitHub: null,
  gitHubTrusted: false,
  gitHubProblem: null,
};

const idleLogin: GitHubLoginDto = {
  status: 'idle',
  url: null,
  userCode: null,
  error: null,
};

describe('SettingsPage', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SettingsPage],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const render = async (
    settings: AppSettingsDto = {
      gitAuthorName: null,
      gitAuthorEmail: null,
      timeZone: 'Europe/Berlin',
    },
    github: GitHubStatusDto = status(),
    server: HealthResponse | null = health(),
    sshKey: SshKeyDto = noKey,
  ) => {
    const fixture = TestBed.createComponent(SettingsPage);
    fixture.detectChanges();
    http.expectOne('/api/settings').flush(settings);
    http.expectOne('/api/github/status').flush(github);
    http.expectOne('/api/notifications').flush(notificationStatus());
    http.expectOne('/api/settings/review').flush({
      engine: 'claude-code',
      models: { 'claude-code': 'claude-fable-5-2', codex: null },
      effort: 'high',
    });
    flushEngines(http);
    http.expectOne('/api/accounts').flush(mainAccountList());
    http.expectOne('/api/accounts/switching').flush({ threshold: 95 });
    http.expectOne('/api/remote-control/settings').flush({ enabled: false });
    http.expectOne('/api/limits').flush({ accounts: [] });
    http.expectOne('/api/models').flush({
      models: [],
      source: 'fallback',
      updatedAt: null,
    });
    const healthRequest = http.expectOne('/api/health');
    if (server) {
      healthRequest.flush(server);
    } else {
      healthRequest.flush(null, { status: 502, statusText: 'Bad Gateway' });
    }
    http.expectOne('/api/ssh-key').flush(sshKey);
    fixture.detectChanges();
    // The login of the GitHub card (once its status is there).
    for (const request of http.match('/api/github/login')) {
      request.flush(idleLogin);
    }
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const all = (testId: string) =>
      [...element.querySelectorAll(`[data-testid="${testId}"]`)].map((node) =>
        words(node),
      );
    return { fixture, element, all };
  };

  it('says when the commit identity is not set', async () => {
    const { all } = await render();
    expect(all('identity-missing')[0]).toContain('cannot start');
    expect(all('author-name')).toEqual([]);
  });

  it('shows the commit identity read-only', async () => {
    const { element, all } = await render({
      gitAuthorName: 'Ada Lovelace',
      gitAuthorEmail: 'ada@example.com',
      timeZone: 'UTC',
    });
    expect(all('identity-missing')).toEqual([]);
    expect(all('author-name')).toEqual(['Ada Lovelace']);
    expect(all('author-email')).toEqual(['ada@example.com']);
    expect(element.querySelector('[data-testid="save-identity"]')).toBeNull();
  });

  it('shows the GitHub login, repository count and organizations', async () => {
    const { element, all } = await render();
    expect(all('github-login')).toEqual(['alice']);
    expect(
      (
        element.querySelector(
          '[data-testid="github-login"] a',
        ) as HTMLAnchorElement
      ).href,
    ).toBe('https://github.com/alice');
    expect(all('github-repository-count')).toEqual(['15 accessible']);
    expect(all('github-organizations')).toEqual(['acme, other']);
    expect(all('github-missing-scopes')).toEqual([]);
    expect(all('github-problem')).toEqual([]);
    expect(all('github-error')).toEqual([]);
    expect(all('github-login-start')).toEqual(['Log in again']);
  });

  it('offers to create an SSH key when there is none', async () => {
    const { all } = await render();
    expect(all('ssh-key-missing')[0]).toContain('no SSH key yet');
    expect(all('ssh-key-create')).toEqual(['Create SSH key']);
    expect(all('ssh-key-add-github')).toEqual([]);
  });

  it('shows the SSH key and offers to add it to GitHub', async () => {
    const { all } = await render(undefined, status(), health(), {
      ...noKey,
      exists: true,
      publicKey: 'ssh-ed25519 AAAAkey claude-remote-manager',
      fingerprint: 'SHA256:abc',
      onGitHub: false,
    });
    expect(all('ssh-key-public')).toEqual([
      'ssh-ed25519 AAAAkey claude-remote-manager',
    ]);
    expect(all('ssh-key-fingerprint')).toEqual(['SHA256:abc']);
    expect(all('ssh-key-github')).toEqual(['not added']);
    expect(all('ssh-key-create')).toEqual([]);
    expect(all('ssh-key-add-github')).toEqual(['Add to GitHub']);
  });

  it('says when the SSH key is on GitHub', async () => {
    const { all } = await render(undefined, status(), health(), {
      ...noKey,
      exists: true,
      publicKey: 'ssh-ed25519 AAAAkey claude-remote-manager',
      onGitHub: true,
      gitHubTrusted: true,
    });
    expect(all('ssh-key-github')).toEqual(['added']);
    expect(all('ssh-key-add-github')).toEqual([]);
  });

  it("offers to trust GitHub's host keys for a key added by hand", async () => {
    const { all } = await render(undefined, status(), health(), {
      ...noKey,
      exists: true,
      publicKey: 'ssh-ed25519 AAAAkey claude-remote-manager',
      onGitHub: true,
      gitHubTrusted: false,
    });
    expect(all('ssh-key-github')[0]).toContain(
      'host keys are not in known_hosts',
    );
    expect(all('ssh-key-add-github')).toEqual(['Add to GitHub']);
  });

  it('offers no GitHub login or key upload with GitHub off', async () => {
    const { all } = await render(
      undefined,
      status({
        configured: false,
        login: null,
        scopes: null,
        accounts: [],
        repositoryCount: null,
      }),
      health(),
      {
        ...noKey,
        exists: true,
        publicKey: 'ssh-ed25519 AAAAkey claude-remote-manager',
        gitHubProblem: 'GitHub is off',
      },
    );
    expect(all('github-login-start')).toEqual([]);
    expect(all('ssh-key-add-github')).toEqual([]);
    expect(all('ssh-key-github')).toEqual(['GitHub is off']);
  });

  it('leaves out organizations and an unknown repository count', async () => {
    const { all } = await render(
      undefined,
      status({
        accounts: [{ login: 'alice', type: 'User' }],
        repositoryCount: null,
      }),
    );
    expect(all('github-login')).toEqual(['alice']);
    expect(all('github-repository-count')).toEqual([]);
    expect(all('github-organizations')).toEqual([]);
  });

  it('says which scopes the login lacks and offers a new login', async () => {
    const { all } = await render(
      undefined,
      status({
        scopes: ['repo'],
        missingScopes: ['read:org', 'workflow'],
      }),
    );
    const text = all('github-missing-scopes')[0];
    expect(text).toContain('read:org, workflow');
    expect(text).toContain('log in again');
    expect(all('github-login-start')).toEqual(['Log in to GitHub']);
  });

  it('shows why GitHub cannot be asked', async () => {
    const { all } = await render(
      undefined,
      status({ error: 'GitHub rate limit exceeded' }),
    );
    expect(all('github-error')).toEqual(['GitHub rate limit exceeded']);
    expect(all('github-login')).toEqual(['alice']);
  });

  it('shows the problem and how to log in when gh is not usable', async () => {
    const { all } = await render(
      undefined,
      status({
        problem: 'gh is not logged in',
        login: null,
        scopes: null,
        accounts: [],
        repositoryCount: null,
      }),
    );
    const text = all('github-problem')[0];
    expect(text).toContain('gh is not logged in');
    expect(all('github-login-start')).toEqual(['Log in to GitHub']);
    expect(all('ssh-key-add-github')).toEqual([]);
    expect(all('github-login')).toEqual([]);
    expect(all('github-not-configured')).toEqual([]);
  });

  it('keeps the result of a login that ended the problem', async () => {
    const { fixture, element, all } = await render(
      undefined,
      status({
        problem: 'gh is not logged in',
        login: null,
        scopes: null,
        accounts: [],
        repositoryCount: null,
      }),
    );
    (
      element.querySelector('[data-testid="github-login-start"]') as HTMLElement
    ).click();
    const failed = {
      status: 'failed',
      url: null,
      userCode: null,
      error: 'logged in, but gh auth setup-git failed: no git',
    } as const;
    http.expectOne({ method: 'POST', url: '/api/github/login' }).flush(failed);
    fixture.detectChanges();
    // The login refreshes the GitHub status and the SSH key.
    http.expectOne('/api/github/status?refresh=1').flush(status());
    http.expectOne('/api/ssh-key').flush(noKey);
    fixture.detectChanges();
    expect(http.match('/api/github/login')).toEqual([]);
    expect(all('github-login')[0]).toContain('alice');
    expect(all('github-login-error')[0]).toContain('setup-git failed');
  });

  it('says when GitHub is off', async () => {
    const { all } = await render(
      undefined,
      status({
        configured: false,
        login: null,
        scopes: null,
        accounts: [],
        repositoryCount: null,
      }),
    );
    expect(all('github-not-configured')[0]).toContain('GitHub is off');
    expect(all('github-login')).toEqual([]);
    expect(all('github-problem')).toEqual([]);
  });

  it('shows the server status, version, commit and date in a card', async () => {
    const { all } = await render();
    expect(all('server-status')).toEqual(['ok']);
    expect(all('server-version')).toEqual(['sha-0123456']);
    expect(all('server-commit')).toEqual(['0123456']);
    expect(all('server-date')).toEqual(['2026-11-21 00:30']);
  });

  it('says when the server is not reachable', async () => {
    const { all } = await render(undefined, status(), null);
    expect(all('server-unreachable')[0]).toContain('not reachable');
    expect(all('server-version')).toEqual([]);
  });

  it('shows the release version of tagged builds, else the image tag', () => {
    expect(displayVersion(health({ version: '1.2.3' }))).toBe('1.2.3');
    expect(displayVersion(health())).toBe('sha-0123456');
    expect(displayVersion(health({ commit: null }))).toBe('0.0.0');
  });
});

describe('SettingsPage review settings', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SettingsPage],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('shows the reviewer defaults without a round limit', async () => {
    const fixture = TestBed.createComponent(SettingsPage);
    fixture.detectChanges();
    http.expectOne('/api/settings').flush({
      gitAuthorName: null,
      gitAuthorEmail: null,
      timeZone: 'UTC',
    });
    http.expectOne('/api/github/status').flush(status());
    http.expectOne('/api/notifications').flush(notificationStatus());
    http.expectOne('/api/health').flush(health());
    http.expectOne('/api/settings/review').flush({
      engine: 'claude-code',
      models: { 'claude-code': 'claude-fable-5-2', codex: null },
      effort: 'high',
    });
    flushEngines(http);
    http.expectOne('/api/accounts').flush(mainAccountList());
    http.expectOne('/api/accounts/switching').flush({ threshold: 95 });
    http.expectOne('/api/remote-control/settings').flush({ enabled: false });
    http.expectOne('/api/limits').flush({ accounts: [] });
    http.expectOne('/api/models').flush({
      models: [
        {
          value: 'opus',
          label: 'Opus 5.5',
          description: '',
          resolvedModel: 'claude-opus-5-5',
        },
      ],
      source: 'claude-code',
      updatedAt: null,
    });
    http.expectOne('/api/ssh-key').flush(noKey);
    fixture.detectChanges();
    http.expectOne('/api/github/login').flush(idleLogin);
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const card = element.querySelector(
      '[data-testid="review-settings-card"]',
    ) as HTMLElement;
    expect(words(card)).toContain('Fable 5.2');
    expect(words(card)).toContain('High');
    // No round limit any more.
    expect(
      card.querySelector('[data-testid="review-default-rounds"]'),
    ).toBeNull();
  });
});
