import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import type {
  CreateRepositoryRequest,
  NewGitHubRepository,
  RepositoryBranchesResponse,
  RepositoryDto,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { isRetiredClone } from '@claude-remote-manager/shared-types';
import {
  RepositoriesApi,
  errorMessage,
} from '../repositories/repositories-api';
import {
  GitHubProjectFields,
  githubTargetComplete,
} from '../repositories/github-project-fields';
import { RepositoryField } from '../repositories/repository-field';
import { AppIcon } from '../ui/icon';
import { SessionsApi } from './sessions-api';
import { agentName, engineOf } from '../engines/engines-store';

/** Same rule as the API (and the new-session form). */
const PROJECT_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** Where the repository to add comes from (as in the new-session form). */
export type AdditionSource = 'registered' | 'url' | 'project';

/**
 * "Add repository" in the session details: the same choices as the
 * new-session form (a registered repository or local project, one from
 * GitHub, one by clone URL, a new project, local or on GitHub)
 * and the base branch. Repositories from GitHub, by URL and new projects
 * are registered first through the same routes as there. The session then
 * prepares the clone in the background (its progress is in the history).
 */
@Component({
  selector: 'app-add-repository',
  host: { class: 'block' },
  imports: [
    AppIcon,
    FormsModule,
    GitHubProjectFields,
    MatButtonModule,
    MatFormFieldModule,
    MatInputModule,
    MatSelectModule,
    RepositoryField,
  ],
  templateUrl: './add-repository.html',
})
export class AddRepository {
  private readonly sessionsApi = inject(SessionsApi);
  private readonly repositoriesApi = inject(RepositoriesApi);

  readonly session = input.required<SessionDto>();
  /** "Claude", "Codex": the session's agent in sentences. */
  protected readonly agent = computed(() =>
    agentName(engineOf(this.session())),
  );
  /** Requests can be sent (connected). */
  readonly enabled = input(true);
  /** The session after the request was accepted. */
  readonly changed = output<SessionDto>();

  protected readonly open = signal(false);
  protected readonly source = signal<AdditionSource>('registered');
  protected readonly repositories = signal<RepositoryDto[]>([]);
  protected readonly loaded = signal(false);
  protected readonly repositoryId = signal('');
  protected readonly baseBranch = signal('');
  protected readonly branches = signal(
    new Map<string, RepositoryBranchesResponse>(),
  );
  protected cloneUrl = '';
  protected projectName = '';
  /** The new project's repository on GitHub; `null`: a local project. */
  protected readonly projectGitHub = signal<NewGitHubRepository | null>(null);
  protected readonly busy = signal(false);
  /** The field registers a repository from GitHub (its choice follows). */
  protected readonly fieldBusy = signal(false);
  protected readonly error = signal<string | null>(null);

  /** Repositories that are part of the session already. */
  protected readonly present = computed(
    () =>
      new Set(
        this.session().directories.flatMap((directory) =>
          directory.repository ? [directory.repository.id] : [],
        ),
      ),
  );
  /** A repository is being added already (one at a time). */
  protected readonly adding = computed(() =>
    this.session().directories.some(
      (directory) => directory.addition?.state === 'preparing',
    ),
  );
  /** Whether the session can take another repository now. */
  protected readonly available = computed(() => {
    const session = this.session();
    return (
      !session.archivedAt &&
      session.status !== 'preparing' &&
      session.pendingMessage === null &&
      !session.directories.some(
        (directory) =>
          directory.state === 'removed' && !isRetiredClone(directory),
      )
    );
  });
  constructor() {
    // The form goes away while the session is unavailable, its field with
    // it (cancelling a registration that would have cleared the flag).
    effect(() => {
      if (!this.available()) {
        untracked(() => this.fieldBusy.set(false));
      }
    });
  }

  protected readonly projectValid = () =>
    PROJECT_NAME_PATTERN.test(this.projectName.trim()) &&
    githubTargetComplete(this.projectGitHub());

  protected show(): void {
    this.open.set(true);
    this.error.set(null);
    this.fieldBusy.set(false);
    if (!this.loaded()) {
      this.repositoriesApi.list().subscribe({
        next: ({ repositories }) => {
          this.repositories.set(repositories);
          this.loaded.set(true);
        },
        error: (error: unknown) => {
          this.loaded.set(true);
          this.error.set(
            errorMessage(error, 'The repositories could not be loaded.'),
          );
        },
      });
    }
  }

  protected hide(): void {
    this.open.set(false);
    this.error.set(null);
  }

  protected setSource(source: AdditionSource): void {
    // A field that goes away cancels its registration; the same one keeps it.
    if (source !== this.source()) {
      this.fieldBusy.set(false);
    }
    this.source.set(source);
    this.error.set(null);
  }

  protected choose(repositoryId: string): void {
    this.repositoryId.set(repositoryId);
    this.baseBranch.set('');
    if (repositoryId && !this.branches().has(repositoryId)) {
      this.repositoriesApi.branches(repositoryId).subscribe({
        next: (branches) =>
          this.branches.update((map) =>
            new Map(map).set(repositoryId, branches),
          ),
        error: () => undefined,
      });
    }
  }

  protected branchOptions(): string[] {
    return this.branches().get(this.repositoryId())?.branches ?? [];
  }

  protected defaultLabel(): string {
    const id = this.repositoryId();
    const known =
      this.branches().get(id)?.defaultBranch ??
      this.repositories().find((repository) => repository.id === id)
        ?.defaultBranch;
    return known ? `Default (${known})` : 'Default branch';
  }

  /** Registers a repository by URL or a new project, then chooses it. */
  protected register(): void {
    const github = this.projectGitHub();
    const request: CreateRepositoryRequest | null =
      this.source() === 'url'
        ? this.cloneUrl.trim()
          ? { cloneUrl: this.cloneUrl.trim() }
          : null
        : this.projectValid()
          ? {
              projectName: this.projectName.trim(),
              ...(github ? { github } : {}),
            }
          : null;
    if (!request || this.busy()) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.repositoriesApi.create(request).subscribe({
      next: (repository) => {
        this.busy.set(false);
        this.cloneUrl = '';
        this.projectName = '';
        this.projectGitHub.set(null);
        this.registered(repository);
      },
      error: (error: unknown) => {
        this.busy.set(false);
        this.error.set(
          errorMessage(error, 'The repository could not be registered.'),
        );
      },
    });
  }

  protected add(): void {
    const repositoryId = this.repositoryId();
    if (!repositoryId || this.busy() || this.fieldBusy() || !this.enabled()) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.sessionsApi
      .addRepository(this.session().id, {
        repositoryId,
        ...(this.baseBranch() ? { baseBranch: this.baseBranch() } : {}),
      })
      .subscribe({
        next: (session) => {
          this.busy.set(false);
          this.repositoryId.set('');
          this.baseBranch.set('');
          this.open.set(false);
          this.changed.emit(session);
        },
        error: (error: unknown) => {
          this.busy.set(false);
          this.error.set(
            errorMessage(error, 'The repository could not be added.'),
          );
        },
      });
  }

  /**
   * A repository chosen in the field (registered by it if it was only on
   * GitHub) or newly registered here: listed and chosen.
   */
  protected registered(repository: RepositoryDto): void {
    this.repositories.update((list) =>
      list.some((entry) => entry.id === repository.id)
        ? list
        : [...list, repository].sort((a, b) =>
            a.fullName.localeCompare(b.fullName),
          ),
    );
    this.source.set('registered');
    if (this.present().has(repository.id)) {
      this.error.set(`${repository.fullName} is already part of this session.`);
      return;
    }
    // Picked again: keep the chosen base branch.
    if (repository.id !== this.repositoryId()) {
      this.choose(repository.id);
    }
  }
}
