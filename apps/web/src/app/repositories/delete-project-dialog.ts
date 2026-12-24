import { Component, inject, output, signal, viewChild } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { RouterLink } from '@angular/router';
import type {
  RepositoryDeletionPreview,
  RepositoryDto,
} from '@claude-remote-manager/shared-types';
import type { Subscription } from 'rxjs';
import { formatBytes } from '../sessions/format';
import { AppDialog } from '../ui/dialog';
import { Toasts } from '../ui/toasts';
import { RepositoriesApi, errorMessage } from './repositories-api';

/**
 * Confirms deleting a local project for good. It has no remote, so its
 * code is lost; while sessions use it, they are listed and must be deleted
 * first.
 */
@Component({
  selector: 'app-delete-project-dialog',
  imports: [
    AppDialog,
    MatButtonModule,
    MatCheckboxModule,
    MatProgressBarModule,
    RouterLink,
  ],
  template: `
    <app-dialog
      heading="Delete this local project for good?"
      testId="delete-project-dialog"
      (closed)="onClosed()"
    >
      @if (project(); as project) {
        <p class="wrap-anywhere">
          <code>{{ project.fullName }}</code>
        </p>
        @if (preview(); as preview) {
          @if (preview.sessions.length > 0) {
            <p class="text-error" role="alert">
              Sessions use this project. Delete them first, archived ones too;
              their usage stays in the statistics.
            </p>
            <ul
              class="pl-5 wrap-anywhere"
              data-testid="delete-project-sessions"
            >
              @for (session of preview.sessions; track session.id) {
                <li>
                  <a
                    [routerLink]="['/sessions', session.id]"
                    (click)="close()"
                    >{{ session.title || 'Untitled session' }}</a
                  >
                  @if (session.archived) {
                    (archived)
                  }
                </li>
              }
            </ul>
          } @else if (preview.blocked) {
            <p class="text-error" role="alert">{{ preview.blocked }}.</p>
          } @else {
            <p>
              The project has no remote: this deletes the only copy of its code
              here{{
                preview.bytes === null
                  ? ''
                  : ' (' + formatBytes(preview.bytes) + ')'
              }}, and its setup script. This cannot be undone.
            </p>
            @if (preview.branches.length > 0) {
              <p class="mb-1">Branches that are lost:</p>
              <ul
                class="mt-0 max-h-[140px] overflow-auto pl-5 wrap-anywhere"
                data-testid="delete-project-branches"
              >
                @for (branch of preview.branches; track branch) {
                  <li>
                    <code>{{ branch }}</code>
                  </li>
                }
              </ul>
            }
            <mat-checkbox
              [checked]="accepted()"
              (change)="accepted.set($event.checked)"
              data-testid="delete-project-accept"
              >I accept losing this project's code</mat-checkbox
            >
          }
        } @else if (!error()) {
          <mat-progress-bar mode="indeterminate" />
        }
        @if (error(); as text) {
          <p class="text-error wrap-anywhere" role="alert">{{ text }}</p>
        }
      }
      <div dialog-actions>
        <button matButton type="button" (click)="close()">Cancel</button>
        <button
          matButton="filled"
          class="app-danger"
          type="button"
          [disabled]="
            !preview() || !!preview()?.blocked || !accepted() || busy()
          "
          (click)="confirm()"
          data-testid="delete-project-confirm"
        >
          Delete project
        </button>
      </div>
    </app-dialog>
  `,
})
export class DeleteProjectDialog {
  private readonly api = inject(RepositoriesApi);
  private readonly toasts = inject(Toasts);
  private readonly dialog = viewChild.required(AppDialog);
  private reading: Subscription | null = null;

  /** Emitted with its ID after the project was deleted. */
  readonly deleted = output<string>();

  protected readonly formatBytes = formatBytes;
  /** The project asked about; `null` while the dialog is closed. */
  protected readonly project = signal<RepositoryDto | null>(null);
  protected readonly preview = signal<RepositoryDeletionPreview | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly accepted = signal(false);
  protected readonly busy = signal(false);

  show(project: RepositoryDto): void {
    this.project.set(project);
    this.preview.set(null);
    this.error.set(null);
    this.accepted.set(false);
    this.busy.set(false);
    this.dialog().open();
    this.reading?.unsubscribe();
    this.reading = this.api.deletionPreview(project.id).subscribe({
      next: (preview) => this.preview.set(preview),
      error: (error: unknown) =>
        this.error.set(errorMessage(error, 'The project could not be read.')),
    });
  }

  protected confirm(): void {
    const project = this.project();
    if (!project || this.busy()) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.api.delete(project.id).subscribe({
      next: () => {
        if (this.project() === project) {
          this.close();
        }
        this.toasts.show({ title: `${project.fullName} deleted` });
        this.deleted.emit(project.id);
      },
      error: (error: unknown) => {
        const message = errorMessage(error, 'The project was not deleted.');
        if (this.project() === project) {
          this.busy.set(false);
          this.error.set(message);
        } else {
          // Closed meanwhile (Esc): the error must not get lost.
          this.toasts.show({ title: message, kind: 'error' });
        }
      },
    });
  }

  protected close(): void {
    this.dialog().close();
    this.onClosed();
  }

  protected onClosed(): void {
    this.project.set(null);
    this.reading?.unsubscribe();
    this.reading = null;
  }
}
