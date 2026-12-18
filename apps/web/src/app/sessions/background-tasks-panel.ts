import {
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { MatButtonModule } from '@angular/material/button';
import type { BackgroundTaskDto } from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import { AppDatePipe, formatRelative } from '../ui/dates';
import { AppDialog } from '../ui/dialog';
import { AppIcon } from '../ui/icon';
import { Toasts } from '../ui/toasts';
import { SessionsApi } from './sessions-api';

/** After this, a task asked to stop that still runs can be stopped again. */
export const STOP_RETRY_MS = 15_000;

/** What kind of task Claude Code's task type stands for. */
export function backgroundTaskKind(task: BackgroundTaskDto): string {
  switch (task.type) {
    case 'local_agent':
      return task.agentType ? `Agent · ${task.agentType}` : 'Agent';
    case 'local_bash':
      return 'Command';
    case 'local_workflow':
      return 'Workflow';
    default:
      return task.type.includes('monitor') ? 'Monitor' : task.type;
  }
}

/**
 * The background tasks of the session's process (subagents, background
 * commands, monitors, workflows, watchers), each with a Stop button that
 * asks first. Claude Code reports a stopped task to Claude, which may go
 * on by itself.
 */
@Component({
  selector: 'app-background-tasks-panel',
  host: { class: 'block' },
  imports: [AppDatePipe, AppDialog, AppIcon, MatButtonModule],
  template: `
    <details class="type-body-medium" open data-testid="background-tasks">
      <summary class="app-section-label m-0 cursor-pointer">
        Background tasks {{ tasks().length }}
      </summary>
      <ul class="my-1 list-none p-0">
        @for (task of tasks(); track task.id) {
          <li
            class="flex items-center gap-2"
            [class.pl-4]="task.parentId !== null"
            data-testid="background-task"
          >
            <div class="min-w-0 flex-1">
              <!-- Only the header toggles: the full text below stays selectable. -->
              <button
                type="button"
                class="flex w-full cursor-pointer items-baseline gap-2 border-0 bg-transparent px-0 py-1 text-left text-inherit [font:inherit]"
                [attr.aria-expanded]="expanded().has(task.id)"
                [attr.aria-label]="label(task)"
                [title]="tooltip(task)"
                (click)="toggle(task.id)"
                data-testid="background-task-toggle"
              >
                @if (expanded().has(task.id)) {
                  <span
                    class="type-body-small min-w-0 flex-1 text-on-surface-variant"
                    data-testid="background-task-details"
                    >{{ details(task) }}</span
                  >
                } @else {
                  <span
                    class="type-code min-w-0 flex-1 truncate"
                    data-testid="background-task-line"
                    >{{ task.description || task.id }}</span
                  >
                  <span
                    class="type-body-small shrink-0 text-on-surface-variant"
                    >{{ task.since | appDate: 'relative' : now() }}</span
                  >
                }
              </button>
              @if (expanded().has(task.id)) {
                <div
                  class="type-code pb-1 wrap-anywhere select-text"
                  data-testid="background-task-text"
                >
                  {{ task.description || task.id }}
                </div>
              }
            </div>
            <button
              type="button"
              class="icon-btn"
              [disabled]="stopping().has(task.id)"
              [attr.aria-label]="'Stop ' + (task.description || task.id)"
              title="Stop"
              (click)="ask(task)"
              data-testid="background-task-stop"
            >
              <app-icon name="stop" />
            </button>
          </li>
        }
      </ul>
    </details>
    <app-dialog
      heading="Stop this background task?"
      testId="stop-task-dialog"
      (closed)="confirming.set(null)"
    >
      @if (confirming(); as task) {
        <p class="wrap-anywhere">
          <span class="font-medium">{{ task.description || task.id }}</span>
          ({{ kind(task) }})
        </p>
        <p class="text-on-surface-variant">
          Claude learns that it was stopped and may go on by itself.
        </p>
      }
      @if (confirming(); as task) {
        <div dialog-actions>
          <button matButton type="button" (click)="dialog().close()">
            Cancel
          </button>
          <button
            matButton="filled"
            class="app-danger"
            type="button"
            (click)="stop(task)"
            data-testid="stop-task-confirm"
          >
            Stop task
          </button>
        </div>
      }
    </app-dialog>
  `,
})
export class BackgroundTasksPanel {
  private readonly api = inject(SessionsApi);
  private readonly toasts = inject(Toasts);
  protected readonly dialog = viewChild.required(AppDialog);

  readonly sessionId = input.required<string>();
  readonly tasks = input.required<BackgroundTaskDto[]>();

  protected readonly kind = backgroundTaskKind;
  /** Tasks shown in full; the others take one line. */
  protected readonly expanded = signal<ReadonlySet<string>>(new Set());
  protected readonly confirming = signal<BackgroundTaskDto | null>(null);
  /** Tasks asked to stop that the server still reports. */
  protected readonly stopping = signal<ReadonlySet<string>>(new Set());
  protected readonly now = signal(Date.now());
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      this.retryTimers.forEach((retry) => clearTimeout(retry));
    });
    effect(() => {
      const ids = new Set(this.tasks().map((task) => task.id));
      // Ended tasks: a task that runs again under its ID can be stopped,
      // and starts collapsed.
      this.expanded.update((expanded) =>
        [...expanded].every((id) => ids.has(id))
          ? expanded
          : new Set([...expanded].filter((id) => ids.has(id))),
      );
      this.stopping.update((stopping) =>
        [...stopping].every((id) => ids.has(id))
          ? stopping
          : new Set([...stopping].filter((id) => ids.has(id))),
      );
      const confirming = this.confirming();
      if (confirming && !ids.has(confirming.id)) {
        // The task ended while the user was asked.
        this.dialog().close();
      }
    });
  }

  protected toggle(id: string): void {
    this.expanded.update((ids) => {
      const next = new Set(ids);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }

  /** Kind, watcher and age of a task, shown when it is expanded. */
  protected details(task: BackgroundTaskDto): string {
    return [
      this.kind(task),
      ...(task.ambient ? ['watcher'] : []),
      `since ${formatRelative(task.since, this.now())}`,
    ].join(' · ');
  }

  /** The toggle's accessible name: the description, collapsed or not. */
  protected label(task: BackgroundTaskDto): string {
    return `${task.description || task.id}, ${this.details(task)}`;
  }

  protected tooltip(task: BackgroundTaskDto): string {
    return `${task.description || task.id}\n${this.details(task)}`;
  }

  protected ask(task: BackgroundTaskDto): void {
    this.confirming.set(task);
    this.dialog().open();
  }

  protected stop(task: BackgroundTaskDto): void {
    this.dialog().close();
    this.setStopping(task.id, true);
    this.api.stopBackgroundTask(this.sessionId(), task.id).subscribe({
      // The task leaves the list once Claude Code reports it ended; if it
      // still runs after a while, it can be stopped again.
      next: () => {
        const retry = setTimeout(() => {
          this.retryTimers.delete(retry);
          this.setStopping(task.id, false);
        }, STOP_RETRY_MS);
        this.retryTimers.add(retry);
      },
      error: (error: unknown) => {
        this.setStopping(task.id, false);
        if (error instanceof HttpErrorResponse && error.status === 404) {
          // It ended before the request arrived.
          return;
        }
        this.toasts.show({
          title: 'The task was not stopped',
          lines: [errorMessage(error, 'The server did not answer.')],
          kind: 'error',
        });
      },
    });
  }

  private setStopping(id: string, on: boolean): void {
    this.stopping.update((ids) => {
      const next = new Set(ids);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }
}
