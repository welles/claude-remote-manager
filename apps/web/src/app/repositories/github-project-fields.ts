import {
  Component,
  DestroyRef,
  inject,
  input,
  model,
  signal,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import type {
  GitHubAccountDto,
  NewGitHubRepository,
} from '@claude-remote-manager/shared-types';
import { GitHubApi } from '../github/github-api';
import { errorMessage } from './repositories-api';

/** A local project, or a GitHub repository whose account is chosen. */
export const githubTargetComplete = (
  target: NewGitHubRepository | null,
): boolean => target === null || target.owner !== '';

/**
 * The GitHub part of a form for a new project: whether to create a
 * repository there, in which account or organization, and its visibility.
 * `target` is `null` for a local project; its owner is empty until the
 * accounts are known (see {@link githubTargetComplete}).
 */
@Component({
  selector: 'app-github-project-fields',
  host: { class: 'flex flex-col gap-2' },
  imports: [MatCheckboxModule, MatFormFieldModule, MatSelectModule],
  template: `
    <mat-checkbox
      [checked]="target() !== null"
      (change)="toggle($event.checked)"
      [disabled]="disabled()"
      data-testid="github-project"
      >Create a repository on GitHub</mat-checkbox
    >
    @if (target(); as chosen) {
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <mat-form-field
          appearance="outline"
          class="min-w-0 flex-[1_1_200px]"
          subscriptSizing="dynamic"
        >
          <mat-label>Account or organization</mat-label>
          <mat-select
            [value]="chosen.owner"
            (selectionChange)="patch({ owner: $event.value })"
            [disabled]="disabled() || accounts().length === 0"
            data-testid="github-project-owner"
          >
            @for (account of accounts(); track account.login) {
              <mat-option [value]="account.login">{{
                account.login
              }}</mat-option>
            }
          </mat-select>
        </mat-form-field>
        <mat-checkbox
          [checked]="chosen.private !== false"
          (change)="patch({ private: $event.checked })"
          [disabled]="disabled()"
          data-testid="github-project-private"
          >Private</mat-checkbox
        >
      </div>
      @if (problem(); as message) {
        <p
          class="m-0 text-error wrap-anywhere"
          data-testid="github-project-problem"
        >
          {{ message }}
        </p>
      }
    }
  `,
})
export class GitHubProjectFields implements OnInit {
  private readonly github = inject(GitHubApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly target = model<NewGitHubRepository | null>(null);
  readonly disabled = input(false);

  protected readonly accounts = signal<GitHubAccountDto[]>([]);
  /** Why no account can be chosen. */
  protected readonly problem = signal<string | null>(null);

  ngOnInit(): void {
    // Shown again with an earlier choice.
    if (this.target()) {
      this.load();
    }
  }

  protected toggle(checked: boolean): void {
    if (!checked) {
      this.target.set(null);
      return;
    }
    this.target.set({
      owner: this.accounts()[0]?.login ?? '',
      private: true,
    });
    if (this.accounts().length === 0) {
      this.load();
    }
  }

  protected patch(change: Partial<NewGitHubRepository>): void {
    const target = this.target();
    if (target) {
      this.target.set({ ...target, ...change });
    }
  }

  private load(): void {
    this.problem.set(null);
    this.github
      .status()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (status) => {
          // The owner's account first, then the organizations.
          this.accounts.set(status.accounts);
          const first = status.accounts[0];
          if (!first) {
            this.problem.set(
              status.configured
                ? (status.problem ??
                    status.error ??
                    'No GitHub account is available.')
                : 'GitHub is off',
            );
          } else if (this.target()?.owner === '') {
            this.patch({ owner: first.login });
          }
        },
        error: (error: unknown) =>
          this.problem.set(
            errorMessage(error, 'The GitHub accounts could not be loaded.'),
          ),
      });
  }
}
