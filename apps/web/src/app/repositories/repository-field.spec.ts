import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type {
  GitHubRepositoryDto,
  RepositoryDto,
} from '@claude-remote-manager/shared-types';
import {
  REPOSITORY_SEARCH_DEBOUNCE_MS,
  RepositoryField,
  type RepositoryOption,
} from './repository-field';

interface FieldInternals {
  text(): unknown;
  opened(): void;
  typed(value: unknown): void;
  closed(): void;
  enter(event: Event, list: { panelOpen: boolean; openPanel(): void }): void;
  choose(option: RepositoryOption): void;
  options(): RepositoryOption[];
  isTaken(option: RepositoryOption): boolean;
  error(): string | null;
  githubError(): string | null;
}

const registered = (
  id: string,
  fullName: string,
  extra: Partial<RepositoryDto> = {},
): RepositoryDto =>
  ({
    id,
    fullName,
    owner: fullName.split('/')[0],
    name: fullName.split('/')[1],
    cloneUrl: `https://github.com/${fullName}.git`,
    local: false,
    github: null,
    defaultBranch: 'main',
    ...extra,
  }) as RepositoryDto;

const remote = (
  id: number,
  fullName: string,
  registeredRepositoryId: string | null = null,
): GitHubRepositoryDto => ({
  id,
  owner: fullName.split('/')[0],
  name: fullName.split('/')[1],
  fullName,
  private: false,
  archived: false,
  defaultBranch: 'main',
  description: null,
  pushedAt: null,
  htmlUrl: `https://github.com/${fullName}`,
  registeredRepositoryId,
});

describe('RepositoryField', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
    await TestBed.configureTestingModule({
      imports: [RepositoryField],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    vi.useRealTimers();
  });

  const render = (repositories: RepositoryDto[], value = '') => {
    const fixture = TestBed.createComponent(RepositoryField);
    fixture.componentRef.setInput('repositories', repositories);
    fixture.componentRef.setInput('value', value);
    fixture.detectChanges();
    const chosen: RepositoryDto[] = [];
    fixture.componentInstance.chosen.subscribe((repository) =>
      chosen.push(repository),
    );
    return {
      fixture,
      field: fixture.componentInstance as unknown as FieldInternals,
      chosen,
    };
  };

  const answer = (query: string, repositories: GitHubRepositoryDto[]) => {
    vi.advanceTimersByTime(REPOSITORY_SEARCH_DEBOUNCE_MS);
    const search = http.expectOne(
      (request) => request.url === '/api/github/repositories',
    );
    expect(search.request.params.get('query')).toBe(query);
    // Paginated after leaving out the registered ones.
    expect(search.request.params.get('unregistered')).toBe('true');
    search.flush({
      repositories,
      total: repositories.length,
      page: 1,
      perPage: 20,
      fetchedAt: '2026-01-01T00:00:00Z',
    });
  };

  /** Answers the list of registered repositories read on opening. */
  const listed = (repositories: RepositoryDto[]) =>
    http
      .expectOne({ method: 'GET', url: '/api/repositories' })
      .flush({ repositories, strayDirectories: [] });

  const names = (options: RepositoryOption[]) =>
    options.map((option) => `${option.kind}:${option.repository.fullName}`);

  it('lists registered repositories first, then the rest of GitHub', () => {
    const app = registered('r1', 'acme/app', {
      github: { repositoryId: 1, htmlUrl: 'https://github.com/acme/app' },
    });
    const tool = registered('p1', 'local/tool', {
      local: true,
      cloneUrl: null,
    });
    const { field } = render([app, tool], 'r1');
    expect(field.text()).toBe('acme/app');

    field.opened();
    listed([app, tool]);
    answer('', [
      remote(1, 'acme/app', 'r1'),
      remote(2, 'acme/lib'),
      remote(3, 'acme/docs'),
    ]);
    expect(names(field.options())).toEqual([
      'registered:acme/app',
      'registered:local/tool',
      'github:acme/lib',
      'github:acme/docs',
    ]);

    // Typing filters the registered ones here and asks GitHub again.
    field.typed('acme ');
    answer('acme', [remote(1, 'acme/app', 'r1'), remote(2, 'acme/lib')]);
    expect(names(field.options())).toEqual([
      'registered:acme/app',
      'github:acme/lib',
    ]);

    // Closing without a choice shows the chosen one again.
    field.closed();
    expect(field.text()).toBe('acme/app');
  });

  it("keeps GitHub's matches by description for the current query", () => {
    const { field } = render([]);
    field.typed('payment');
    answer('payment', [remote(2, 'acme/lib')]);
    expect(names(field.options())).toEqual(['github:acme/lib']);
  });

  it('forgets the typed filter when the list closes', () => {
    const app = registered('r1', 'acme/app');
    const lib = registered('r2', 'acme/lib');
    const { field } = render([app, lib], 'r1');
    field.typed('lib');
    answer('lib', []);
    expect(names(field.options())).toEqual(['registered:acme/lib']);
    field.closed();
    expect(field.text()).toBe('acme/app');
    expect(names(field.options())).toEqual([
      'registered:acme/app',
      'registered:acme/lib',
    ]);
  });

  it('searches again when the list reopens, by the text it shows', () => {
    const app = registered('r1', 'acme/app');
    const { field } = render([app], 'r1');
    field.typed('lib');
    answer('lib', [remote(2, 'acme/lib')]);
    field.closed();
    // Reopened with the chosen name shown: the whole list again.
    field.opened();
    listed([app]);
    answer('', [remote(2, 'acme/lib'), remote(3, 'acme/docs')]);
    expect(names(field.options())).toEqual([
      'registered:acme/app',
      'github:acme/lib',
      'github:acme/docs',
    ]);
    // Reopened with typed text: searched by it.
    field.typed('doc');
    answer('doc', [remote(3, 'acme/docs')]);
    field.opened();
    listed([app]);
    answer('doc', [remote(3, 'acme/docs')]);
  });

  it('counts no further GitHub matches while the new query is asked', () => {
    const { fixture, field } = render([]);
    field.typed('');
    vi.advanceTimersByTime(REPOSITORY_SEARCH_DEBOUNCE_MS);
    http
      .expectOne((request) => request.url === '/api/github/repositories')
      .flush({
        repositories: [remote(2, 'acme/lib')],
        total: 150,
        page: 1,
        perPage: 20,
        fetchedAt: '2026-01-01T00:00:00Z',
      });
    const more = () =>
      (fixture.componentInstance as unknown as { more(): number }).more();
    expect(more()).toBe(149);
    field.typed('lib');
    expect(more()).toBe(0);
    answer('lib', [remote(2, 'acme/lib')]);
  });

  it('lists repositories registered elsewhere since the form loaded', () => {
    const app = registered('r1', 'acme/app');
    const { field, chosen } = render([app], 'r1');
    field.opened();
    const lib = registered('r2', 'acme/lib');
    listed([app, lib]);
    // GitHub leaves out every registered repository, acme/lib too.
    answer('', []);
    expect(names(field.options())).toEqual([
      'registered:acme/app',
      'registered:acme/lib',
    ]);
    field.choose({ kind: 'registered', repository: lib });
    expect(chosen).toEqual([lib]);
  });

  it('keeps Enter from submitting the form; it opens a closed list', () => {
    const { field } = render([]);
    const enter = () =>
      new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    const list = { panelOpen: true, openPanel: vi.fn() };
    const open = enter();
    field.enter(open, list);
    expect(open.defaultPrevented).toBe(true);
    expect(list.openPanel).not.toHaveBeenCalled();
    list.panelOpen = false;
    const closed = enter();
    field.enter(closed, list);
    expect(closed.defaultPrevented).toBe(true);
    expect(list.openPanel).toHaveBeenCalledTimes(1);
    // Picked by the autocomplete (which closed the list): left alone.
    const picked = enter();
    picked.preventDefault();
    field.enter(picked, list);
    expect(list.openPanel).toHaveBeenCalledTimes(1);
  });

  it('emits a registered repository right away', () => {
    const app = registered('r1', 'acme/app');
    const { field, chosen } = render([app]);
    field.choose({ kind: 'registered', repository: app });
    expect(chosen).toEqual([app]);
    expect(field.text()).toBe('acme/app');
  });

  it('registers a repository that is only on GitHub, then emits it', () => {
    const { fixture, field, chosen } = render([]);
    let picking = 0;
    fixture.componentInstance.picking.subscribe(() => picking++);
    const busy: boolean[] = [];
    fixture.componentInstance.busy.subscribe((value) => busy.push(value));
    field.choose({ kind: 'github', repository: remote(2, 'acme/lib') });
    // Announced before the registration finishes.
    expect(picking).toBe(1);
    expect(busy).toEqual([true]);
    const register = http.expectOne({
      method: 'POST',
      url: '/api/repositories',
    });
    expect(register.request.body).toEqual({ githubRepositoryId: 2 });
    const lib = registered('r2', 'acme/lib');
    register.flush(lib);
    expect(chosen).toEqual([lib]);
    expect(busy).toEqual([true, false]);
  });

  it('emits nothing once the field is gone (its choice was removed)', () => {
    const { fixture, field, chosen } = render([]);
    field.choose({ kind: 'github', repository: remote(2, 'acme/lib') });
    const register = http.expectOne({
      method: 'POST',
      url: '/api/repositories',
    });
    fixture.destroy();
    expect(register.cancelled).toBe(true);
    expect(chosen).toEqual([]);
  });

  it("filters GitHub's previous results by the new query at once", () => {
    const { field } = render([]);
    field.typed('');
    answer('', [remote(2, 'acme/lib'), remote(3, 'acme/docs')]);
    field.typed('lib');
    // GitHub has not answered the new query yet.
    expect(names(field.options())).toEqual(['github:acme/lib']);
    answer('lib', [remote(2, 'acme/lib')]);
  });

  it('says why a repository could not be registered', () => {
    const { field, chosen } = render([]);
    field.choose({ kind: 'github', repository: remote(2, 'acme/lib') });
    http
      .expectOne({ method: 'POST', url: '/api/repositories' })
      .flush(
        { message: 'clone failed' },
        { status: 500, statusText: 'Server Error' },
      );
    expect(chosen).toEqual([]);
    expect(field.error()).toBe('clone failed');
    expect(field.text()).toBe('');
  });

  it('shows repositories chosen elsewhere as not choosable', () => {
    const app = registered('r1', 'acme/app');
    const lib = registered('r2', 'acme/lib');
    const { fixture, field } = render([app, lib], 'r1');
    fixture.componentRef.setInput('taken', new Set(['r1', 'r2']));
    expect(field.isTaken({ kind: 'registered', repository: app })).toBe(false);
    expect(field.isTaken({ kind: 'registered', repository: lib })).toBe(true);
  });

  it('keeps the registered ones when GitHub cannot be asked', () => {
    const app = registered('r1', 'acme/app');
    const { field } = render([app]);
    field.typed('app');
    vi.advanceTimersByTime(REPOSITORY_SEARCH_DEBOUNCE_MS);
    http
      .expectOne((request) => request.url === '/api/github/repositories')
      .flush(
        { message: 'gh is not logged in' },
        { status: 503, statusText: 'Service Unavailable' },
      );
    expect(names(field.options())).toEqual(['registered:acme/app']);
    expect(field.githubError()).toBe('gh is not logged in');
  });
});
