import { provideHttpClient } from '@angular/common/http';
import { accountDto, mainAccountList } from '../accounts/testing/accounts';
import { AccountsStore } from '../accounts/accounts-store';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type {
  AccountDto,
  AgentEngineId,
  EnvironmentDto,
  RepositoryDto,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { flushEngines } from '../engines/testing/engines';
import { enginePresets } from '../environments/testing/environments';
import { NewSessionForm, type RepositoryChoice } from './new-session-form';
import { sessionDto } from './testing/session-dto';
import { EditorDriver } from '../testing/editor';

const repository = (
  id: string,
  fullName: string,
  defaultBranch = 'main',
): RepositoryDto => {
  const [owner, name] = fullName.split('/');
  return {
    id,
    owner,
    name,
    fullName,
    cloneUrl: `https://github.com/${fullName}.git`,
    local: false,
    github: null,
    defaultBranch,
    localPath: `/repos/${fullName}`,
    setupScript: null,
    clonedAt: '2026-01-01T00:00:00.000Z',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    lastError: null,
    activity: null,
    clones: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
};

/** The protected API of the form, for driving it in tests. */
interface FormInternals {
  prompt: string;
  model: string;
  accountId: string;
  permissionMode: string;
  projectName: string;
  mode(): 'repository' | 'project' | 'scratch';
  choices(): RepositoryChoice[];
  setMode(mode: 'repository' | 'project' | 'scratch'): void;
  addRepository(): void;
  removeRepository(index: number): void;
  chooseRepository(index: number, id: string): void;
  chooseBaseBranch(index: number, branch: string): void;
  canStart(): boolean;
  create(): void;
  pickRepository(index: number, repository: RepositoryDto): void;
  canAddRepository(): boolean;
  setRegistering(key: number, busy: boolean): void;
  images: AttachmentDrafts;
  environmentId(): string;
  chooseEnvironment(id: string): void;
  touched: boolean;
  engine(): AgentEngineId;
  pickEngine(engine: AgentEngineId): void;
  modeOptions(): { value: string }[];
  modelOptions(): { value: string; label: string }[];
}

import type { AttachmentDrafts } from '../attachments/attachment-drafts';

/** The choices without their row keys. */
const plain = (choices: RepositoryChoice[]) =>
  choices.map(({ repositoryId, baseBranch }) => ({ repositoryId, baseBranch }));

describe('NewSessionForm', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [NewSessionForm],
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
    repositories: RepositoryDto[],
    environments: EnvironmentDto[] = [],
    {
      engines = ['claude-code'],
      accounts = mainAccountList().accounts,
    }: { engines?: AgentEngineId[]; accounts?: AccountDto[] } = {},
  ) => {
    const fixture = TestBed.createComponent(NewSessionForm);
    const created: SessionDto[] = [];
    fixture.componentInstance.created.subscribe((session) =>
      created.push(session),
    );
    fixture.detectChanges();
    flushEngines(http, ...engines);
    http.expectOne('/api/accounts').flush({ accounts });
    http.expectOne('/api/models').flush({
      models: [
        {
          value: null,
          label: 'Default (recommended)',
          description: '',
          resolvedModel: 'claude-x',
        },
        {
          value: 'haiku',
          label: 'Haiku 5',
          description: 'Fast',
          resolvedModel: 'claude-haiku-5',
        },
      ],
      source: 'claude-code',
      updatedAt: null,
    });
    http
      .expectOne('/api/repositories')
      .flush({ repositories, strayDirectories: [] });
    http.expectOne('/api/environments').flush({ environments });
    await fixture.whenStable();
    const form = fixture.componentInstance as unknown as FormInternals;
    const element = fixture.nativeElement as HTMLElement;
    return { fixture, form, element, created };
  };

  it('uses repositories chosen in the field, also new ones from GitHub', async () => {
    const { form } = await render([repository('r1', 'acme/app')]);
    expect(form.canAddRepository()).toBe(false);
    // Registered by the field: listed and chosen.
    form.pickRepository(0, repository('g1', 'alice/tool'));
    http
      .expectOne('/api/repositories/g1/branches')
      .flush({ defaultBranch: null, branches: [] });
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'g1', baseBranch: '' },
    ]);
    expect(form.canAddRepository()).toBe(true);
    form.addRepository();
    form.pickRepository(1, repository('r1', 'acme/app'));
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: [] });
    // Choosing the same one again changes nothing.
    form.chooseBaseBranch(1, 'dev');
    form.pickRepository(1, repository('r1', 'acme/app'));
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'g1', baseBranch: '' },
      { repositoryId: 'r1', baseBranch: 'dev' },
    ]);
  });

  it('keeps the other repositories in their fields when one is removed', async () => {
    const { form, fixture, element } = await render([
      repository('r1', 'acme/app'),
      repository('r2', 'acme/lib'),
      repository('r3', 'acme/docs'),
    ]);
    for (const [index, id] of ['r1', 'r2', 'r3'].entries()) {
      if (index > 0) {
        form.addRepository();
      }
      form.chooseRepository(index, id);
      http
        .expectOne(`/api/repositories/${id}/branches`)
        .flush({ defaultBranch: 'main', branches: [] });
    }
    fixture.detectChanges();
    await fixture.whenStable();
    form.removeRepository(1);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    const values = [
      ...element.querySelectorAll<HTMLInputElement>(
        '[data-testid="repository-search"]',
      ),
    ].map((input) => input.value);
    expect(values).toEqual(['acme/app', 'acme/docs']);
  });

  it('keeps a row (and its field) when its base branch changes', async () => {
    const { form, fixture, element } = await render([
      repository('r1', 'acme/app'),
    ]);
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main', 'dev'] });
    fixture.detectChanges();
    await fixture.whenStable();
    const before = element.querySelector('app-repository-field');
    form.chooseBaseBranch(0, 'dev');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(element.querySelector('app-repository-field')).toBe(before);
  });

  it('does not start while a row registers its repository', async () => {
    const { form } = await render([repository('r1', 'acme/app')]);
    form.prompt = 'x';
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: [] });
    expect(form.canStart()).toBe(true);
    const key = form.choices()[0].key;
    form.setRegistering(key, true);
    expect(form.canStart()).toBe(false);
    form.setRegistering(key, false);
    expect(form.canStart()).toBe(true);
    // A removed row no longer holds the form up.
    form.addRepository();
    const added = form.choices()[1].key;
    form.setRegistering(added, true);
    form.removeRepository(1);
    expect(form.canStart()).toBe(true);
  });

  it('ignores a repository another row has already', async () => {
    const { form } = await render([repository('r1', 'acme/app')]);
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: [] });
    form.addRepository();
    form.pickRepository(1, repository('r1', 'acme/app'));
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'r1', baseBranch: '' },
      { repositoryId: '', baseBranch: '' },
    ]);
  });

  it('starts a session on a main repository plus another with a base branch', async () => {
    const { fixture, form, element, created } = await render([
      repository('r1', 'acme/app'),
      repository('r2', 'acme/lib', 'trunk'),
    ]);
    expect(form.mode()).toBe('repository');
    // New sessions start in auto mode.
    expect(form.permissionMode).toBe('auto');
    expect(element.textContent).toContain('Main repository');
    form.prompt = ' Add the export ';
    expect(form.canStart()).toBe(false);

    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });
    form.addRepository();
    form.chooseRepository(1, 'r2');
    http
      .expectOne('/api/repositories/r2/branches')
      .flush({ defaultBranch: 'trunk', branches: ['release', 'trunk'] });
    form.chooseBaseBranch(1, 'release');
    form.model = 'haiku';
    form.permissionMode = 'plan';
    fixture.detectChanges();
    await fixture.whenStable();
    expect(element.textContent).toContain('Additional repository');
    // What the chosen mode means.
    expect(element.textContent).toContain('presents the plan for approval');
    expect(form.canStart()).toBe(true);

    form.create();
    const request = http.expectOne({ method: 'POST', url: '/api/sessions' });
    expect(request.request.body).toEqual({
      prompt: 'Add the export',
      model: 'haiku',
      permissionMode: 'plan',
      repositories: [
        { repositoryId: 'r1' },
        { repositoryId: 'r2', baseBranch: 'release' },
      ],
    });
    request.flush(sessionDto({ id: 'new', status: 'preparing' }));
    expect(created.map((session) => session.id)).toEqual(['new']);
    expect(form.prompt).toBe('');
  });

  it('starts a new project, optionally with repositories', async () => {
    const { form } = await render([repository('r1', 'acme/lib')]);
    form.prompt = 'Build a tool';
    form.setMode('project');
    expect(plain(form.choices())).toEqual([]);
    form.projectName = '../bad';
    expect(form.canStart()).toBe(false);
    form.projectName = 'new-tool';
    expect(form.canStart()).toBe(true);
    form.addRepository();
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });

    form.create();
    expect(
      http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
    ).toEqual({
      prompt: 'Build a tool',
      permissionMode: 'auto',
      repositories: [{ repositoryId: 'r1' }],
      newProject: { name: 'new-tool' },
    });

    // Back to a repository: the chosen one becomes the main repository.
    form.setMode('repository');
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'r1', baseBranch: '' },
    ]);
    form.removeRepository(0);
    expect(plain(form.choices())).toEqual([]);
  });

  it('stays on repositories when none is registered (GitHub has more)', async () => {
    const { form, element, fixture } = await render([]);
    fixture.detectChanges();
    expect(form.mode()).toBe('repository');
    expect(
      element.querySelector('[data-testid="repository-search"]'),
    ).not.toBeNull();
    expect(element.textContent).toContain('Add one by clone URL');
  });

  it('shows why a session could not be started', async () => {
    const { fixture, form, element } = await render([
      repository('r1', 'acme/app'),
    ]);
    form.prompt = 'x';
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });
    form.create();
    http
      .expectOne({ method: 'POST', url: '/api/sessions' })
      .flush(
        { message: 'model is not a valid model name' },
        { status: 400, statusText: 'Bad Request' },
      );
    fixture.detectChanges();
    await fixture.whenStable();
    expect(
      element.querySelector('[data-testid="create-error"]')?.textContent,
    ).toContain('model is not a valid model name');
  });

  it('sends an explicitly chosen default mode', async () => {
    const { form } = await render([]);
    form.prompt = 'Ask first';
    form.setMode('scratch');
    form.permissionMode = 'default';
    form.create();
    expect(
      http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
    ).toEqual({
      prompt: 'Ask first',
      permissionMode: 'default',
      scratch: true,
    });
  });

  it('offers the accounts when there are several and sends the chosen one', async () => {
    const { form, fixture, element } = await render([]);
    expect(element.querySelector('[data-testid="account"]')).toBeNull();
    TestBed.inject(AccountsStore).accounts.set([
      accountDto(),
      accountDto({ id: 'a1', name: 'Work', isDefault: false, position: 1 }),
    ]);
    fixture.detectChanges();
    expect(element.querySelector('[data-testid="account"]')).not.toBeNull();
    form.prompt = 'Hi';
    form.setMode('scratch');
    form.accountId = 'a1';
    form.create();
    expect(
      http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
    ).toMatchObject({ accountId: 'a1' });
  });

  it("names the environment's account as the preselected choice and leaves it to the server", async () => {
    const { form, fixture, element } = await render(
      [],
      [
        environment({
          isDefault: true,
          presets: enginePresets({ accountId: 'a1' }),
        }),
      ],
      {
        accounts: [
          accountDto(),
          accountDto({ id: 'a1', name: 'Work', isDefault: false, position: 1 }),
        ],
      },
    );
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const select = element.querySelector('[data-testid="account"]');
    expect(select?.textContent).toContain('Environment (Work)');
    form.prompt = 'Hi';
    form.setMode('scratch');
    form.create();
    const body = http.expectOne({ method: 'POST', url: '/api/sessions' })
      .request.body;
    expect(body.environmentId).toBe('e1');
    // The server prefers it, or passes it over while its limit is used up.
    expect(body.accountId).toBeUndefined();
  });

  it('keeps an account picked before the default environment arrives', async () => {
    const fixture = TestBed.createComponent(NewSessionForm);
    fixture.detectChanges();
    flushEngines(http, 'claude-code');
    http.expectOne('/api/accounts').flush({
      accounts: [
        accountDto(),
        accountDto({ id: 'a1', name: 'Work', isDefault: false, position: 1 }),
      ],
    });
    http
      .expectOne('/api/models')
      .flush({ models: [], source: 'claude-code', updatedAt: null });
    http
      .expectOne('/api/repositories')
      .flush({ repositories: [], strayDirectories: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const form = fixture.componentInstance as unknown as FormInternals;
    // As the select does on a pick.
    const select = fixture.debugElement.query(
      (node) => node.attributes['data-testid'] === 'account',
    );
    select.triggerEventHandler('ngModelChange', 'main');
    expect(element.querySelector('[data-testid="account"]')).not.toBeNull();
    http.expectOne('/api/environments').flush({
      environments: [
        environment({
          isDefault: true,
          presets: enginePresets({ accountId: 'a1' }),
        }),
      ],
    });
    await fixture.whenStable();
    expect(form.environmentId()).toBe('');
    expect(form.accountId).toBe('main');
  });

  it("goes back to an environment's account when the environment is chosen", async () => {
    const { form, fixture, element } = await render(
      [],
      [
        environment({ id: 'e0', name: 'Plain', isDefault: true }),
        environment({ presets: enginePresets({ accountId: 'a1' }) }),
      ],
      {
        accounts: [
          accountDto(),
          accountDto({
            id: 'a1',
            name: 'Work',
            isDefault: false,
            position: 1,
            loggedIn: false,
          }),
        ],
      },
    );
    form.accountId = 'main';
    form.chooseEnvironment('e1');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(form.accountId).toBe('');
    expect(
      element.querySelector('[data-testid="account"]')?.textContent,
    ).toContain('Environment (Claude; Work logged out)');
    // Without a preset: the default again.
    form.chooseEnvironment('e0');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      element.querySelector('[data-testid="account"]')?.textContent,
    ).toContain('Default (Claude)');
  });

  it('starts a scratch session without repository', async () => {
    const { form } = await render([repository('r1', 'acme/app')]);
    form.prompt = 'Quick question';
    form.setMode('scratch');
    expect(plain(form.choices())).toEqual([]);
    expect(form.canStart()).toBe(true);

    form.create();
    expect(
      http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
    ).toEqual({
      prompt: 'Quick question',
      permissionMode: 'auto',
      scratch: true,
    });
  });

  it('shows the chosen repository in its field', async () => {
    const { form, fixture } = await render([
      { ...repository('p1', 'local/tool'), cloneUrl: null, local: true },
    ]);
    form.chooseRepository(0, 'p1');
    http
      .expectOne('/api/repositories/p1/branches')
      .flush({ defaultBranch: 'main', branches: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    // ngModel writes the field's value a tick later.
    fixture.detectChanges();
    await fixture.whenStable();
    const field = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="repository-search"]',
    ) as HTMLInputElement | null;
    expect(field?.value).toBe('local/tool');
  });

  it('starts a session with images for the first message', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
    const { form } = await render([]);
    form.setMode('scratch');
    expect(form.canStart()).toBe(false);
    form.images.add([
      new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' }),
    ]);
    // Not before the upload is done.
    expect(form.canStart()).toBe(false);
    http
      .expectOne('/api/attachments')
      .flush({ id: 'a1', name: 'shot.png', mediaType: 'image/png', size: 1 });
    expect(form.canStart()).toBe(true);
    form.create();
    expect(
      http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
    ).toEqual({
      prompt: '',
      attachmentIds: ['a1'],
      permissionMode: 'auto',
      scratch: true,
    });
  });
  it('completes # references from the chosen GitHub repositories and sends them', async () => {
    const { fixture, form, element } = await render([
      {
        ...repository('r1', 'acme/app'),
        github: { repositoryId: 1, htmlUrl: '' },
      },
      repository('r2', 'acme/plain'),
    ]);
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: [] });
    await fixture.whenStable();
    new EditorDriver(element, 'new-prompt').type('Fix #1');
    await new Promise((resolve) => setTimeout(resolve, 200));
    http
      .expectOne(
        (request) =>
          request.url === '/api/github/references' &&
          request.params.get('repositories') === 'acme/app' &&
          request.params.get('query') === '1',
      )
      .flush({
        results: [
          {
            repository: 'acme/app',
            number: 17,
            kind: 'issue',
            title: 'Crash',
            state: 'open',
            draft: false,
            url: 'https://github.com/acme/app/issues/17',
            author: null,
            updatedAt: null,
          },
        ],
        errors: [],
      });
    await fixture.whenStable();
    (
      element.querySelector(
        '[data-testid="reference-suggestion"]',
      ) as HTMLElement
    ).dispatchEvent(new MouseEvent('mousedown'));
    await fixture.whenStable();
    expect(form.prompt).toBe('Fix #17 ');
    form.create();
    const request = http.expectOne('/api/sessions');
    expect(request.request.body).toMatchObject({
      prompt: 'Fix #17',
      references: [{ token: '#17', repository: 'acme/app', number: 17 }],
    });
    request.flush(sessionDto());
    // The chip asked GitHub about #17 meanwhile (or does so now).
    await new Promise((resolve) => setTimeout(resolve, 450));
    http
      .match('/api/github/references/acme/app/17')
      .forEach((pending) =>
        pending.flush({ message: 'x' }, { status: 404, statusText: 'x' }),
      );
  });
  const environment = (
    overrides: Partial<EnvironmentDto> = {},
  ): EnvironmentDto => ({
    id: 'e1',
    name: 'Staging',
    instructions: null,
    setupScript: null,
    presetEngine: null,
    presets: enginePresets(),
    model: null,
    permissionMode: null,
    repositories: [],
    isDefault: false,
    variables: [],
    files: [],
    sessions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  it('does not offer accounts near their limit for new sessions', async () => {
    const { fixture, element } = await render([]);
    TestBed.inject(AccountsStore).accounts.set([
      accountDto({ blockedForNewSessions: true }),
      accountDto({ id: 'a1', name: 'Work', isDefault: false, position: 1 }),
    ]);
    fixture.detectChanges();
    await fixture.whenStable();
    (
      element.querySelector(
        '[data-testid="account"] .mat-mdc-select-trigger',
      ) as HTMLElement
    ).click();
    fixture.detectChanges();
    await fixture.whenStable();
    const options = [
      ...document.querySelectorAll<HTMLElement>('mat-option'),
    ].map((node) => ({
      text: node.textContent?.trim(),
      disabled: node.getAttribute('aria-disabled') === 'true',
    }));
    expect(options).toContainEqual({
      text: 'Claude (near limit)',
      disabled: true,
    });
    expect(options).toContainEqual({ text: 'Work', disabled: false });
    // The default choice names the account the server starts with instead.
    expect(options).toContainEqual({
      text: 'Default (Work; Claude near limit)',
      disabled: false,
    });
  });

  describe('the choice without an account of its own', () => {
    const exhausted = (id: string) => ({
      accountId: id,
      windows: [
        {
          type: 'five_hour',
          label: null,
          status: null,
          utilization: 100,
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
          source: 'usage' as const,
          updatedAt: new Date().toISOString(),
        },
      ],
      subscriptionType: null,
      updatedAt: null,
    });
    const label = async (accounts: AccountDto[]) => {
      const { form } = await render([], [], { accounts });
      return (
        form as unknown as { automaticAccount(): { label: string } }
      ).automaticAccount().label;
    };
    const work = (overrides: Partial<AccountDto> = {}) =>
      accountDto({
        id: 'a1',
        name: 'Work',
        isDefault: false,
        position: 1,
        ...overrides,
      });

    it('names the next account while the default is logged out', async () => {
      expect(await label([accountDto({ loggedIn: false }), work()])).toBe(
        'Default (Work; Claude logged out)',
      );
    });

    it('names the next account whose limit is not used up when all are at the threshold', async () => {
      // Nobody is blocked while no account is below the threshold.
      expect(
        await label([
          accountDto({ limits: exhausted('main') }),
          work({ limits: exhausted('a1') }),
          accountDto({
            id: 'a2',
            name: 'Spare',
            isDefault: false,
            position: 2,
          }),
        ]),
      ).toBe('Default (Spare; Claude limit reached)');
    });

    it('keeps the default when no other account can stand in', async () => {
      expect(
        await label([
          accountDto({ limits: exhausted('main') }),
          work({ loggedIn: false }),
        ]),
      ).toBe('Default (Claude)');
    });
  });

  it("names the account that stands in for the environment's account near its limit", async () => {
    const { fixture, element } = await render(
      [],
      [
        environment({
          isDefault: true,
          presets: enginePresets({ accountId: 'a1' }),
        }),
      ],
      {
        accounts: [
          accountDto(),
          accountDto({
            id: 'a1',
            name: 'Work',
            isDefault: false,
            position: 1,
            blockedForNewSessions: true,
          }),
        ],
      },
    );
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      element.querySelector('[data-testid="account"]')?.textContent,
    ).toContain('Environment (Claude; Work near limit)');
  });

  it('marks the fields whose values differ from their defaults', async () => {
    const { form, fixture, element } = await render(
      [repository('r1', 'acme/app')],
      [environment()],
    );
    TestBed.inject(AccountsStore).accounts.set([
      accountDto(),
      accountDto({ id: 'a1', name: 'Work', isDefault: false, position: 1 }),
    ]);
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main', 'release'] });
    fixture.detectChanges();
    const changed = () =>
      [
        'environment-select',
        'branch-select',
        'account',
        'model',
        'permission-mode',
      ].filter((id) =>
        element
          .querySelector(`[data-testid="${id}"]`)
          ?.closest('mat-form-field')
          ?.classList.contains('field-changed'),
      );
    expect(changed()).toEqual([]);

    form.chooseEnvironment('e1');
    form.chooseBaseBranch(0, 'release');
    form.accountId = 'a1';
    form.model = 'haiku';
    form.permissionMode = 'plan';
    fixture.detectChanges();
    expect(changed()).toEqual([
      'environment-select',
      'branch-select',
      'account',
      'model',
      'permission-mode',
    ]);

    // Back to the defaults; the default branch picked by name is no change.
    form.chooseEnvironment('');
    form.chooseBaseBranch(0, 'main');
    form.accountId = '';
    form.model = '';
    form.permissionMode = 'auto';
    fixture.detectChanges();
    expect(changed()).toEqual([]);
  });

  it('marks values an environment presets as changed, its account too', async () => {
    const { form, fixture, element } = await render(
      [repository('r1', 'acme/app')],
      [
        environment({
          presets: enginePresets({
            model: 'haiku',
            permissionMode: 'plan',
            accountId: 'a1',
          }),
        }),
      ],
    );
    TestBed.inject(AccountsStore).accounts.set([
      accountDto(),
      accountDto({ id: 'a1', name: 'Work', isDefault: false, position: 1 }),
    ]);
    form.chooseEnvironment('e1');
    fixture.detectChanges();
    const marked = (id: string) =>
      element
        .querySelector(`[data-testid="${id}"]`)
        ?.closest('mat-form-field')
        ?.classList.contains('field-changed');
    // The environment's account is left to the server, but still marked.
    expect(form.accountId).toBe('');
    expect(marked('account')).toBe(true);
    expect(marked('model')).toBe(true);
    expect(marked('permission-mode')).toBe(true);
  });

  it('preselects the default environment with its presets and sends it', async () => {
    const { form, fixture, element } = await render(
      [repository('r1', 'acme/app'), repository('r2', 'acme/lib')],
      [
        environment({ id: 'e0', name: 'Other' }),
        environment({
          isDefault: true,
          presets: enginePresets({ model: 'haiku', permissionMode: 'plan' }),
          repositories: [
            { repositoryId: 'r2', baseBranch: 'release' },
            { repositoryId: 'r1' },
          ],
        }),
      ],
    );
    http
      .expectOne('/api/repositories/r2/branches')
      .flush({ defaultBranch: 'main', branches: ['main', 'release'] });
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });
    fixture.detectChanges();
    expect(
      element.querySelector('[data-testid="environment-select"]'),
    ).not.toBeNull();
    expect(form.environmentId()).toBe('e1');
    expect(form.model).toBe('haiku');
    expect(form.permissionMode).toBe('plan');
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'r2', baseBranch: 'release' },
      { repositoryId: 'r1', baseBranch: '' },
    ]);
    // Still editable.
    form.permissionMode = 'auto';
    form.prompt = 'Check the API';
    form.create();
    const request = http.expectOne({ method: 'POST', url: '/api/sessions' });
    expect(request.request.body).toEqual({
      prompt: 'Check the API',
      model: 'haiku',
      permissionMode: 'auto',
      repositories: [
        { repositoryId: 'r2', baseBranch: 'release' },
        { repositoryId: 'r1' },
      ],
      environmentId: 'e1',
    });
    request.flush(sessionDto({ id: 'new', status: 'preparing' }));
  });

  it('starts without environment when None is chosen', async () => {
    const { form } = await render(
      [repository('r1', 'acme/app')],
      [environment({ isDefault: true })],
    );
    form.chooseEnvironment('');
    form.prompt = 'Go';
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });
    form.create();
    const request = http.expectOne({ method: 'POST', url: '/api/sessions' });
    expect(request.request.body.environmentId).toBeUndefined();
    request.flush(sessionDto({ id: 'new', status: 'preparing' }));
  });

  /** Starts the form and answers the model list; the rest is up to the test. */
  const start = () => {
    const fixture = TestBed.createComponent(NewSessionForm);
    fixture.detectChanges();
    flushEngines(http);
    http.expectOne('/api/accounts').flush(mainAccountList());
    http.expectOne('/api/models').flush({
      models: [],
      source: 'claude-code',
      updatedAt: null,
    });
    const form = fixture.componentInstance as unknown as FormInternals;
    return { fixture, form };
  };

  it('does not apply the default environment over choices the user made', async () => {
    const { fixture, form } = start();
    http.expectOne('/api/repositories').flush({
      repositories: [
        repository('r1', 'acme/app'),
        repository('r2', 'acme/lib'),
      ],
      strayDirectories: [],
    });
    form.chooseRepository(0, 'r1');
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });
    http.expectOne('/api/environments').flush({
      environments: [
        environment({
          isDefault: true,
          presets: enginePresets({ model: 'haiku' }),
          repositories: [{ repositoryId: 'r2' }],
        }),
      ],
    });
    await fixture.whenStable();
    expect(form.touched).toBe(true);
    expect(form.environmentId()).toBe('');
    expect(form.model).toBe('');
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'r1', baseBranch: '' },
    ]);
  });

  it('drops preset repositories that are no longer registered', async () => {
    const { fixture, form } = start();
    http.expectOne('/api/environments').flush({
      environments: [
        environment({
          isDefault: true,
          repositories: [{ repositoryId: 'gone' }, { repositoryId: 'r1' }],
        }),
      ],
    });
    http
      .expectOne('/api/repositories/gone/branches')
      .flush({ message: 'x' }, { status: 404, statusText: 'x' });
    http
      .expectOne('/api/repositories/r1/branches')
      .flush({ defaultBranch: 'main', branches: ['main'] });
    expect(form.environmentId()).toBe('e1');
    http.expectOne('/api/repositories').flush({
      repositories: [repository('r1', 'acme/app')],
      strayDirectories: [],
    });
    await fixture.whenStable();
    expect(plain(form.choices())).toEqual([
      { repositoryId: 'r1', baseBranch: '' },
    ]);
  });

  describe('with several engines', () => {
    const chatgpt = (overrides: Partial<AccountDto> = {}) =>
      accountDto({
        id: 'c1',
        provider: 'chatgpt',
        name: 'Personal',
        position: 1,
        isDefault: true,
        main: false,
        ...overrides,
      });
    const codexModels = () =>
      http.expectOne('/api/models?engine=codex').flush({
        models: [
          {
            value: null,
            label: 'Default',
            description: '',
            resolvedModel: 'gpt-5-codex',
          },
          {
            value: 'gpt-5',
            label: 'GPT-5',
            description: '',
            resolvedModel: 'gpt-5',
          },
        ],
        source: 'codex',
        updatedAt: null,
      });

    it('shows no engine choice and sends no engine with Claude Code alone', async () => {
      const { form, element } = await render([]);
      expect(element.querySelector('[data-testid="engine"]')).toBeNull();
      expect(element.textContent).toContain('What should Claude do?');
      form.prompt = 'Hi';
      form.setMode('scratch');
      form.create();
      const body = http.expectOne({ method: 'POST', url: '/api/sessions' })
        .request.body;
      expect(body.engine).toBeUndefined();
    });

    it('switches accounts, models and modes to the chosen engine', async () => {
      const { form, fixture, element } = await render([], [], {
        engines: ['claude-code', 'codex'],
        accounts: [
          accountDto(),
          chatgpt(),
          chatgpt({ id: 'c2', name: 'Work', isDefault: false, position: 2 }),
        ],
      });
      expect(element.querySelector('[data-testid="engine"]')).not.toBeNull();
      expect(form.engine()).toBe('claude-code');
      expect(form.permissionMode).toBe('auto');
      // One Claude account: no account choice.
      expect(element.querySelector('[data-testid="account"]')).toBeNull();

      form.pickEngine('codex');
      codexModels();
      fixture.detectChanges();
      expect(element.textContent).toContain('What should Codex do?');
      expect(form.permissionMode).toBe('untrusted');
      // Another engine is marked; its initial mode is not.
      const marked = (id: string) =>
        element
          .querySelector(`[data-testid="${id}"]`)
          ?.closest('mat-form-field')
          ?.classList.contains('field-changed');
      expect(marked('engine')).toBe(true);
      expect(marked('permission-mode')).toBe(false);
      expect(form.modeOptions().map((option) => option.value)).toEqual([
        'untrusted',
        'on-request',
        'never',
      ]);
      expect(form.modelOptions().map((option) => option.label)).toEqual([
        'Default',
        'GPT-5',
      ]);
      // Two ChatGPT accounts: the choice, with their default.
      expect(element.querySelector('[data-testid="account"]')).not.toBeNull();
      expect(
        (form as unknown as { accounts(): AccountDto[] })
          .accounts()
          .map((account) => account.id),
      ).toEqual(['c1', 'c2']);
      expect(
        (
          form as unknown as { automaticAccount(): { label: string } }
        ).automaticAccount().label,
      ).toBe('Default (Personal)');

      form.prompt = 'Refactor';
      form.setMode('scratch');
      form.model = 'gpt-5';
      form.accountId = 'c2';
      form.create();
      expect(
        http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
      ).toEqual({
        prompt: 'Refactor',
        model: 'gpt-5',
        permissionMode: 'untrusted',
        scratch: true,
        accountId: 'c2',
        engine: 'codex',
      });
    });

    it('names Claude Code when it is chosen among several', async () => {
      const { form } = await render([], [], {
        engines: ['claude-code', 'codex'],
        accounts: [accountDto(), chatgpt()],
      });
      form.prompt = 'Hi';
      form.setMode('scratch');
      form.create();
      expect(
        http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
      ).toMatchObject({ engine: 'claude-code', permissionMode: 'auto' });
    });

    it("applies the environment's presets of the engine in use", async () => {
      const { form } = await render(
        [],
        [
          environment({
            isDefault: true,
            presets: enginePresets(
              { model: 'haiku', permissionMode: 'plan' },
              { model: 'gpt-5', permissionMode: 'on-request' },
            ),
          }),
        ],
        {
          engines: ['claude-code', 'codex'],
          accounts: [accountDto(), chatgpt()],
        },
      );
      expect(form.engine()).toBe('claude-code');
      expect(form.model).toBe('haiku');
      expect(form.permissionMode).toBe('plan');

      form.pickEngine('codex');
      codexModels();
      expect(form.model).toBe('gpt-5');
      expect(form.permissionMode).toBe('on-request');

      form.pickEngine('claude-code');
      expect(form.model).toBe('haiku');
      expect(form.permissionMode).toBe('plan');
    });

    it("preselects the environment's engine with its presets", async () => {
      const { form } = await render(
        [],
        [
          environment({
            isDefault: true,
            presetEngine: 'codex',
            presets: enginePresets(
              { model: 'haiku' },
              { permissionMode: 'never' },
            ),
          }),
        ],
        {
          engines: ['claude-code', 'codex'],
          accounts: [accountDto(), chatgpt()],
        },
      );
      codexModels();
      expect(form.engine()).toBe('codex');
      expect(form.model).toBe('');
      expect(form.permissionMode).toBe('never');
      form.prompt = 'Hi';
      form.setMode('scratch');
      form.create();
      expect(
        http.expectOne({ method: 'POST', url: '/api/sessions' }).request.body,
      ).toMatchObject({
        engine: 'codex',
        permissionMode: 'never',
        environmentId: 'e1',
      });
    });

    it('keeps the engine the user picked and ignores engines the server lacks', async () => {
      const { form } = await render([], [], {
        engines: ['claude-code', 'codex'],
        accounts: [accountDto(), chatgpt()],
      });
      form.pickEngine('codex');
      codexModels();
      // Picked by the user: an environment's engine does not change it.
      (
        form as unknown as { environments: { set(v: EnvironmentDto[]): void } }
      ).environments.set([
        environment({
          presetEngine: 'claude-code',
          presets: enginePresets({ model: 'haiku' }, { model: 'gpt-5' }),
        }),
      ]);
      form.chooseEnvironment('e1');
      expect(form.engine()).toBe('codex');
      expect(form.model).toBe('gpt-5');
    });

    it('goes back to the default engine when the next environment has none', async () => {
      const { form } = await render(
        [],
        [
          environment({
            isDefault: true,
            presetEngine: 'codex',
            presets: enginePresets({}, { model: 'gpt-5' }),
          }),
          environment({
            id: 'e2',
            name: 'Plain',
            presets: enginePresets({ model: 'haiku' }),
          }),
        ],
        {
          engines: ['claude-code', 'codex'],
          accounts: [accountDto(), chatgpt()],
        },
      );
      codexModels();
      expect(form.engine()).toBe('codex');
      expect(form.model).toBe('gpt-5');
      form.chooseEnvironment('e2');
      expect(form.engine()).toBe('claude-code');
      expect(form.model).toBe('haiku');
      expect(form.permissionMode).toBe('auto');
    });

    /** Loads everything but the engines, with a default environment for Codex. */
    const startWithoutEngines = async () => {
      const fixture = TestBed.createComponent(NewSessionForm);
      fixture.detectChanges();
      http
        .expectOne('/api/accounts')
        .flush({ accounts: [accountDto(), chatgpt()] });
      http
        .expectOne('/api/models')
        .flush({ models: [], source: 'claude-code', updatedAt: null });
      http
        .expectOne('/api/repositories')
        .flush({ repositories: [], strayDirectories: [] });
      http.expectOne('/api/environments').flush({
        environments: [
          environment({
            isDefault: true,
            presetEngine: 'codex',
            presets: enginePresets({}, { permissionMode: 'never' }),
          }),
        ],
      });
      await fixture.whenStable();
      const form = fixture.componentInstance as unknown as FormInternals;
      // Not known yet: Claude Code meanwhile.
      expect(form.engine()).toBe('claude-code');
      return { fixture, form };
    };

    it("switches to the environment's engine once the engines are known", async () => {
      const { fixture, form } = await startWithoutEngines();
      flushEngines(http, 'claude-code', 'codex');
      fixture.detectChanges();
      await fixture.whenStable();
      codexModels();
      expect(form.engine()).toBe('codex');
      expect(form.permissionMode).toBe('never');
    });

    it('does not switch the engine late over changes the user made', async () => {
      const { fixture, form } = await startWithoutEngines();
      form.permissionMode = 'default';
      form.touched = true;
      flushEngines(http, 'claude-code', 'codex');
      fixture.detectChanges();
      await fixture.whenStable();
      expect(form.engine()).toBe('claude-code');
      expect(form.permissionMode).toBe('default');
    });

    it('stays with Claude Code when the server has no Codex', async () => {
      const { form } = await render(
        [],
        [
          environment({
            isDefault: true,
            presetEngine: 'codex',
            presets: enginePresets({ model: 'haiku' }, { model: 'gpt-5' }),
          }),
        ],
      );
      expect(form.engine()).toBe('claude-code');
      expect(form.model).toBe('haiku');
    });

    it('points to the settings while the engine has no account', async () => {
      const { form, fixture, element } = await render([], [], {
        engines: ['claude-code', 'codex'],
      });
      form.prompt = 'Hi';
      form.setMode('scratch');
      expect(element.querySelector('[data-testid="no-account"]')).toBeNull();
      form.pickEngine('codex');
      codexModels();
      fixture.detectChanges();
      expect(
        element.querySelector('[data-testid="no-account"]')?.textContent,
      ).toContain('Codex needs a ChatGPT account');
      expect(form.canStart()).toBe(false);
    });
  });
});
