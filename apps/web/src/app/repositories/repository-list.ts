import { AppDatePipe } from '../ui/dates';
import {
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import { TextFieldModule } from '@angular/cdk/text-field';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatSelectModule } from '@angular/material/select';
import { RouterLink } from '@angular/router';
import type {
  ConnectGitHubRequest,
  CreateRepositoryRequest,
  GitHubAccountDto,
  NewGitHubRepository,
  RepositoryDto,
  SessionCloneDto,
} from '@claude-remote-manager/shared-types';
import { GitHubApi } from '../github/github-api';
import { GitHubRepositoryPicker } from '../github/github-repository-picker';
import { DeleteProjectDialog } from './delete-project-dialog';
import {
  GitHubProjectFields,
  githubTargetComplete,
} from './github-project-fields';
import { RepositoriesApi, errorMessage } from './repositories-api';
import { AppIcon } from '../ui/icon';
import { AppPageBar } from '../ui/page-bar';
import { Toasts } from '../ui/toasts';

/** How often the page reloads while a clone or fetch runs. */
export const ACTIVITY_POLL_MS = 2000;

/** Session slug of a clone path `<sessions>/<slug>/<owner>/<name>`. */
export const cloneSlug = (path: string) =>
  path.split('/').filter(Boolean).at(-3) ?? path;

/**
 * Registered repositories and local projects with their default branch and
 * session clones; orphaned clones are marked. Repositories are added by
 * clone URL, new projects by name (local or on GitHub); each has an editable setup script.
 */
@Component({
  selector: 'app-repository-list',
  host: { class: 'app-page [--app-page-max:1320px]' },
  imports: [
    AppIcon,
    AppPageBar,
    AppDatePipe,
    DeleteProjectDialog,
    FormsModule,
    GitHubProjectFields,
    GitHubRepositoryPicker,
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatSelectModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    RouterLink,
    TextFieldModule,
  ],
  templateUrl: './repository-list.html',
})
export class RepositoryList implements OnInit {
  private readonly api = inject(RepositoriesApi);
  private readonly toasts = inject(Toasts);
  private readonly github = inject(GitHubApi);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);
  protected readonly repositories = signal<RepositoryDto[]>([]);
  protected readonly strayDirectories = signal<string[]>([]);
  protected readonly busy = computed(() =>
    this.repositories().some((repository) => repository.activity !== null),
  );

  protected cloneUrl = '';
  protected projectName = '';
  /** The new project's repository on GitHub; `null`: a local project. */
  protected readonly projectGitHub = signal<NewGitHubRepository | null>(null);
  protected readonly targetComplete = githubTargetComplete;
  protected readonly adding = signal(false);
  protected readonly addError = signal<string | null>(null);

  /** Repository whose setup script is being edited, and the draft. */
  protected readonly editing = signal<string | null>(null);
  protected setupDraft = '';
  protected readonly saving = signal(false);
  protected readonly actionError = signal<{
    id: string;
    message: string;
  } | null>(null);

  /** Local project being put on GitHub, and the form fields. */
  protected readonly publishing = signal<string | null>(null);
  protected readonly owners = signal<GitHubAccountDto[]>([]);
  protected publishMode: 'create' | 'attach' = 'create';
  protected publishOwner = '';
  protected publishName = '';
  protected publishPrivate = true;
  protected publishExisting = '';

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  ngOnInit(): void {
    this.destroyRef.onDestroy(() => this.stopPolling());
    this.load();
  }

  protected add(): void {
    const cloneUrl = this.cloneUrl.trim();
    if (cloneUrl) {
      this.register({ cloneUrl }, () => (this.cloneUrl = ''));
    }
  }

  protected addProject(): void {
    const projectName = this.projectName.trim();
    const github = this.projectGitHub();
    if (projectName && githubTargetComplete(github)) {
      this.register({ projectName, ...(github ? { github } : {}) }, () => {
        this.projectName = '';
        this.projectGitHub.set(null);
      });
    }
  }

  private register(request: CreateRepositoryRequest, done: () => void): void {
    if (this.adding()) {
      return;
    }
    this.adding.set(true);
    this.addError.set(null);
    this.api.create(request).subscribe({
      next: (repository) => {
        this.adding.set(false);
        done();
        this.upsert(repository);
        this.schedulePoll();
      },
      error: (error: unknown) => {
        this.adding.set(false);
        this.addError.set(
          errorMessage(error, 'The repository could not be added.'),
        );
      },
    });
  }

  /** A repository chosen from GitHub is registered and being cloned. */
  protected pickedFromGitHub(repository: RepositoryDto): void {
    this.upsert(repository);
    this.schedulePoll();
  }

  protected openPublish(repository: RepositoryDto): void {
    this.publishMode = 'create';
    this.publishName = repository.name;
    this.publishPrivate = true;
    this.publishExisting = '';
    this.actionError.set(null);
    this.publishing.set(repository.id);
    this.github.status().subscribe({
      next: (status) => {
        if (!status.configured) {
          this.actionError.set({
            id: repository.id,
            message: 'GitHub is off',
          });
        } else if (status.problem) {
          this.actionError.set({ id: repository.id, message: status.problem });
        }
        // Your own account first, then your organizations.
        this.owners.set(status.accounts);
        this.publishOwner ||= status.accounts[0]?.login ?? '';
        if (status.accounts.length === 0) {
          this.publishMode = 'attach';
        }
      },
      error: () => this.owners.set([]),
    });
  }

  protected publish(repository: RepositoryDto): void {
    this.saving.set(true);
    this.actionError.set(null);
    const fail = (error: unknown) => {
      this.saving.set(false);
      this.actionError.set({
        id: repository.id,
        message: errorMessage(error, 'The project could not be put on GitHub.'),
      });
    };
    const connect = (request: ConnectGitHubRequest) =>
      this.api.connectGitHub(repository.id, request).subscribe({
        next: (updated) => {
          this.saving.set(false);
          this.publishing.set(null);
          this.upsert(updated);
        },
        error: fail,
      });
    if (this.publishMode === 'create') {
      connect({
        mode: 'create',
        owner: this.publishOwner,
        name: this.publishName.trim() || repository.name,
        private: this.publishPrivate,
      });
      return;
    }
    const wanted = this.publishExisting.trim().toLowerCase();
    this.github.repositories(wanted, { perPage: 100 }).subscribe({
      next: ({ repositories }) => {
        const found = repositories.find(
          (entry) => entry.fullName.toLowerCase() === wanted,
        );
        if (!found) {
          fail({
            error: {
              message: `${this.publishExisting.trim()} is not accessible to your GitHub account`,
            },
          });
          return;
        }
        connect({ mode: 'attach', githubRepositoryId: found.id });
      },
      error: fail,
    });
  }

  protected fetch(repository: RepositoryDto): void {
    this.actionError.set(null);
    this.api.fetch(repository.id).subscribe({
      next: (updated) => {
        this.upsert(updated);
        this.schedulePoll();
      },
      error: (error: unknown) =>
        this.actionError.set({
          id: repository.id,
          message: errorMessage(error, 'The fetch could not be started.'),
        }),
    });
  }

  /** Gone from the list; clones it left on disk show up as leftovers. */
  protected projectDeleted(id: string): void {
    this.repositories.update((list) => list.filter((entry) => entry.id !== id));
    this.load();
  }

  protected editSetup(repository: RepositoryDto): void {
    this.setupDraft = repository.setupScript ?? '';
    this.actionError.set(null);
    this.editing.set(repository.id);
  }

  protected cancelSetup(): void {
    this.editing.set(null);
  }

  protected saveSetup(repository: RepositoryDto): void {
    this.saving.set(true);
    const script = this.setupDraft.trim() ? this.setupDraft : null;
    this.api.updateSetupScript(repository.id, script).subscribe({
      next: (updated) => {
        this.saving.set(false);
        this.editing.set(null);
        this.upsert(updated);
        this.toasts.show({
          title:
            script || !repository.setupScript
              ? `Setup script of ${updated.fullName} saved`
              : `Setup script of ${updated.fullName} removed`,
          lines: script
            ? ['It runs for new session clones and retried setups.']
            : ['New session clones get no setup.'],
        });
      },
      error: (error: unknown) => {
        this.saving.set(false);
        this.actionError.set({
          id: repository.id,
          message: errorMessage(error, 'The setup script could not be saved.'),
        });
      },
    });
  }

  protected cloneLabel(clone: SessionCloneDto): string {
    return clone.sessionTitle || cloneSlug(clone.path);
  }

  private load(): void {
    this.api.list().subscribe({
      next: ({ repositories, strayDirectories }) => {
        this.repositories.set(repositories);
        this.strayDirectories.set(strayDirectories);
        this.loading.set(false);
        this.loadError.set(null);
        if (this.busy()) {
          this.schedulePoll();
        }
      },
      error: () => {
        this.loadError.set('The repositories could not be loaded.');
        this.loading.set(false);
      },
    });
  }

  private upsert(repository: RepositoryDto): void {
    this.repositories.update((list) => {
      const index = list.findIndex((entry) => entry.id === repository.id);
      const next =
        index >= 0
          ? list.map((entry, i) => (i === index ? repository : entry))
          : [...list, repository];
      return next.sort((a, b) => a.fullName.localeCompare(b.fullName));
    });
  }

  /** Reloads while clones or fetches run, so their result shows up. */
  private schedulePoll(): void {
    this.stopPolling();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.load();
    }, ACTIVITY_POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
