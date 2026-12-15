import {
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MatAutocompleteModule } from '@angular/material/autocomplete';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import type {
  GitHubRepositoryDto,
  RepositoryDto,
} from '@claude-remote-manager/shared-types';
import { Subject, catchError, debounceTime, map, of, switchMap } from 'rxjs';
import { GitHubApi } from '../github/github-api';
import { AppIcon } from '../ui/icon';
import { RepositoriesApi, errorMessage } from './repositories-api';

/** Delay between typing and asking the server. */
export const REPOSITORY_SEARCH_DEBOUNCE_MS = 250;
const GITHUB_PAGE_SIZE = 20;

/** An entry of the list: registered already, or only on GitHub. */
export type RepositoryOption =
  | { kind: 'registered'; repository: RepositoryDto }
  | { kind: 'github'; repository: GitHubRepositoryDto };

/** All words of the query occur in the name (case-insensitive). */
function matches(fullName: string, words: readonly string[]): boolean {
  const name = fullName.toLowerCase();
  return words.every((word) => name.includes(word));
}

/**
 * One field to choose a repository: the registered ones (also local
 * projects) and all repositories the GitHub login can access, in one
 * searchable list. Whether a GitHub repository was registered before does
 * not matter: choosing one that is not registers it (cloning starts in the
 * background), and {@link chosen} emits the registered repository.
 */
@Component({
  selector: 'app-repository-field',
  host: { class: 'block' },
  imports: [
    AppIcon,
    FormsModule,
    MatAutocompleteModule,
    MatFormFieldModule,
    MatInputModule,
  ],
  templateUrl: './repository-field.html',
})
export class RepositoryField {
  private readonly github = inject(GitHubApi);
  private readonly repositoriesApi = inject(RepositoriesApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly label = input('Repository');
  /** The registered repositories. */
  readonly repositories = input.required<readonly RepositoryDto[]>();
  /** ID of the chosen registered repository; `''` for none. */
  readonly value = input('');
  /** IDs chosen elsewhere (e.g. in another field): shown, not choosable. */
  readonly taken = input<ReadonlySet<string>>(new Set());
  /** A repository was chosen (and registered, if it was not). */
  readonly chosen = output<RepositoryDto>();
  /** The user chose an option (before a registration finishes). */
  readonly picking = output<void>();
  /** A GitHub repository is being registered (the value follows after). */
  readonly busy = output<boolean>();

  private readonly chosenName = computed(
    () =>
      this.repositories().find((repository) => repository.id === this.value())
        ?.fullName ?? '',
  );
  /** The field's text: the chosen repository's name, or what is typed. */
  protected readonly text = linkedSignal<unknown>(() => this.chosenName());
  /** What the list is filtered by; empty right after focusing. */
  private readonly query = signal('');
  private readonly githubResults = signal<GitHubRepositoryDto[]>([]);
  /** The query GitHub's results belong to. */
  private readonly githubQuery = signal<string | null>(null);
  private readonly githubTotal = signal(0);
  protected readonly githubError = signal<string | null>(null);
  protected readonly searching = signal(false);
  protected readonly registering = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);

  private readonly searches = new Subject<string>();

  private readonly words = computed(() =>
    this.query().toLowerCase().split(/\s+/).filter(Boolean),
  );
  /**
   * Registered here meanwhile (another field, tab or session, or a
   * registration whose field went away): read when the list opens, since
   * GitHub's part leaves out every registered repository.
   */
  private readonly fetched = signal<readonly RepositoryDto[]>([]);
  /** The registered repositories: the given ones plus those fetched. */
  private readonly known = computed(() => {
    const given = this.repositories();
    const ids = new Set(given.map((repository) => repository.id));
    const extra = this.fetched().filter(
      (repository) => !ids.has(repository.id),
    );
    return extra.length === 0
      ? given
      : [...given, ...extra].sort((a, b) =>
          a.fullName.localeCompare(b.fullName),
        );
  });
  /** Registered repositories first, then GitHub's that are not. */
  protected readonly options = computed<RepositoryOption[]>(() => {
    const words = this.words();
    const known = this.known();
    const registered = known.filter((repository) =>
      matches(repository.fullName, words),
    );
    const registeredIds = new Set(known.map((repository) => repository.id));
    const githubIds = new Set(
      known.map((repository) => repository.github?.repositoryId),
    );
    // While GitHub's results are those of the previous query, by name
    // (GitHub also matches descriptions).
    const stale = this.githubQuery() !== this.query();
    const remote = this.githubResults().filter(
      (repository) =>
        (!stale || matches(repository.fullName, words)) &&
        !githubIds.has(repository.id) &&
        !(
          repository.registeredRepositoryId &&
          registeredIds.has(repository.registeredRepositoryId)
        ),
    );
    return [
      ...registered.map((repository) => ({
        kind: 'registered' as const,
        repository,
      })),
      ...remote.map((repository) => ({
        kind: 'github' as const,
        repository,
      })),
    ];
  });
  /** GitHub has more matches than it listed. */
  protected readonly more = computed(() =>
    // Not the count of the previous query while the new one is asked.
    this.githubQuery() === this.query()
      ? Math.max(0, this.githubTotal() - this.githubResults().length)
      : 0,
  );

  constructor() {
    const subscription = this.searches
      .pipe(
        debounceTime(REPOSITORY_SEARCH_DEBOUNCE_MS),
        switchMap((query) =>
          this.github
            .repositories(query, {
              perPage: GITHUB_PAGE_SIZE,
              unregistered: true,
            })
            .pipe(
              map((response) => ({ query, response, error: null })),
              catchError((error: unknown) =>
                of({
                  query,
                  response: null,
                  error: errorMessage(error, 'GitHub could not be asked.'),
                }),
              ),
            ),
        ),
      )
      .subscribe(({ query, response, error }) => {
        this.searching.set(false);
        this.githubQuery.set(query);
        this.githubResults.set(response?.repositories ?? []);
        this.githubTotal.set(response?.total ?? 0);
        this.githubError.set(error);
      });
    this.destroyRef.onDestroy(() => subscription.unsubscribe());
  }

  /** Focused: the whole list, the chosen name selected to type over. */
  protected focused(input: HTMLInputElement): void {
    input.select();
  }

  /**
   * The list opened (on focus, click or arrow key): searched by the typed
   * text, or the whole list while the field shows the chosen name.
   */
  protected opened(): void {
    this.repositoriesApi
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ repositories }) => this.fetched.set(repositories),
        error: () => undefined,
      });
    const text = this.text();
    this.search(
      typeof text === 'string' && text !== this.chosenName() ? text.trim() : '',
    );
  }

  /** The field's value changed: typed text, or the chosen option. */
  protected typed(value: unknown): void {
    this.text.set(value);
    if (typeof value === 'string') {
      this.search(value.trim());
    }
  }

  private search(query: string): void {
    this.query.set(query);
    this.searching.set(true);
    this.searches.next(query);
  }

  /** The list closed without a choice: back to the chosen name. */
  protected closed(): void {
    if (!this.registering()) {
      this.text.set(this.chosenName());
      this.query.set('');
    }
  }

  protected display = (option: RepositoryOption | string | null): string =>
    typeof option === 'string' ? option : (option?.repository.fullName ?? '');

  protected choose(option: RepositoryOption): void {
    this.error.set(null);
    this.picking.emit();
    if (option.kind === 'registered') {
      this.text.set(option.repository.fullName);
      this.chosen.emit(option.repository);
      return;
    }
    const repository = option.repository;
    this.text.set(repository.fullName);
    this.registering.set(repository.fullName);
    this.busy.emit(true);
    this.repositoriesApi
      .registerGitHub(repository.id)
      // Not into a field that is gone (its choice was removed meanwhile).
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (registered) => {
          this.registering.set(null);
          this.busy.emit(false);
          this.chosen.emit(registered);
          // The name follows the value (unchanged if the form ignores it).
          this.text.set(this.chosenName());
        },
        error: (error: unknown) => {
          this.registering.set(null);
          this.busy.emit(false);
          this.text.set(this.chosenName());
          this.error.set(
            errorMessage(error, `${repository.fullName} could not be added.`),
          );
        },
      });
  }

  /**
   * Enter never submits the surrounding form: with the list open it picks
   * the highlighted option (the first one is), with it closed it opens it
   * (like a select). The autocomplete itself prevents the default when it
   * picks an option, and closes the list then.
   */
  protected enter(
    event: Event,
    list: { panelOpen: boolean; openPanel(): void },
  ): void {
    if (event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    if (!list.panelOpen) {
      list.openPanel();
    }
  }

  protected isTaken(option: RepositoryOption): boolean {
    return (
      option.kind === 'registered' &&
      option.repository.id !== this.value() &&
      this.taken().has(option.repository.id)
    );
  }
}
