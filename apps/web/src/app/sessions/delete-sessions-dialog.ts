import {
  Component,
  DestroyRef,
  Injectable,
  computed,
  effect,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import type {
  DeletionPreview,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import {
  EMPTY,
  catchError,
  concatMap,
  from,
  map,
  mergeMap,
  of,
  type Subscription,
} from 'rxjs';
import { errorMessage } from '../repositories/repositories-api';
import { AppDialog } from '../ui/dialog';
import { Toasts } from '../ui/toasts';
import { LossDetails } from './loss-details';
import { SessionsApi } from './sessions-api';

/** Previews read at the same time (each reads the session's clones). */
const PREVIEWS_AT_ONCE = 4;
/** Failures named in the toast. */
const MAX_FAILURE_LINES = 5;

/** What the API said about deleting one of the sessions. */
interface Checked {
  id: string;
  title: string;
  /** `null`: it could not be read. */
  preview: DeletionPreview | null;
  /** Why it cannot be deleted now. */
  blocked: string | null;
}

/** Deleting it loses work or secrets, or what it holds is unknown. */
function losesSomething(preview: DeletionPreview): boolean {
  return (
    preview.directories.some((directory) => !directory.loss?.clean) ||
    (preview.secrets?.length ?? 0) > 0
  );
}

const count = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;

/** The session is gone already: as good as deleted. */
const isGone = (error: unknown) =>
  error instanceof HttpErrorResponse && error.status === 404;

/**
 * The running deletion. It outlives the dialog that started it: one opened
 * after coming back to the archive shows it instead of starting another.
 */
@Injectable({ providedIn: 'root' })
export class SessionDeletionRun {
  readonly deleting = signal(false);
  readonly stopping = signal(false);
  readonly done = signal(0);
  readonly total = signal(0);
}

/**
 * Deletes several archived sessions for good. Reads first what each would
 * lose: sessions with unsaved work or secrets are listed and kept, unless
 * the user accepts losing it. Deletes one after another; that goes on when
 * the dialog is closed or the page is left (not when the app is).
 */
@Component({
  selector: 'app-delete-sessions-dialog',
  imports: [
    AppDialog,
    LossDetails,
    MatButtonModule,
    MatCheckboxModule,
    MatProgressBarModule,
  ],
  template: `
    <app-dialog
      heading="Delete archived sessions for good?"
      testId="delete-sessions-dialog"
      (closed)="onClosed()"
    >
      @if (open()) {
        @if (deleting()) {
          <p role="status" data-testid="delete-sessions-progress">
            Deleting session {{ done() + 1 }} of {{ total() }}… Keep the app
            open until it is done.
          </p>
          <mat-progress-bar
            mode="determinate"
            [value]="(100 * done()) / total()"
          />
        } @else if (!ready()) {
          <p role="status">
            Checking what would be lost: {{ checked().size }} of
            {{ sessions().length }}…
          </p>
          <mat-progress-bar
            mode="determinate"
            [value]="(100 * checked().size) / sessions().length"
          />
        } @else {
          <p data-testid="delete-sessions-summary">
            @if (safe().length > 0) {
              {{ sessionCount(safe().length) }} can be deleted without losing
              unsaved work.
            } @else {
              No session can be deleted without losing something.
            }
            This cannot be undone: the conversations, attachments, shown files
            and clones are deleted.
          </p>
          @if (risky().length > 0) {
            <section
              class="my-3 rounded-md border border-error px-3 py-2"
              data-testid="delete-sessions-risky"
            >
              <h3 class="m-0 type-title-small text-error">
                {{ sessionCount(risky().length) }} with unsaved work or secrets
              </h3>
              <ul class="my-1 list-none p-0 wrap-anywhere">
                @for (entry of risky(); track entry.id) {
                  <li>
                    <details>
                      <summary class="cursor-pointer py-1">
                        {{ entry.title }}
                      </summary>
                      <div class="pb-2 pl-4">
                        @for (
                          directory of entry.preview?.directories;
                          track directory.position
                        ) {
                          @if (directory.loss; as loss) {
                            @if (!loss.clean) {
                              <strong>{{ directory.name }}</strong>
                              <app-loss-details
                                [loss]="loss"
                                [scratch]="directory.kind === 'scratch'"
                              />
                            }
                          } @else {
                            <p class="my-1 text-error">
                              What {{ directory.name }} holds could not be
                              read{{
                                directory.error ? ': ' + directory.error : ''
                              }}
                            </p>
                          }
                        }
                        @for (
                          secret of entry.preview?.secrets;
                          track secret.id
                        ) {
                          <p class="my-1">
                            Secret <code>{{ secret.name }}</code>
                            @if (
                              secret.origin === 'agent' && !secret.retrievedAt
                            ) {
                              <strong class="text-error">
                                – you never copied or downloaded it</strong
                              >
                            }
                          </p>
                        }
                      </div>
                    </details>
                  </li>
                }
              </ul>
              <mat-checkbox
                [checked]="acceptLoss()"
                (change)="acceptLoss.set($event.checked)"
                data-testid="delete-sessions-accept"
                >Delete {{ risky().length === 1 ? 'it' : 'them' }} too; I accept
                losing this</mat-checkbox
              >
              <p class="hint-text my-1">Otherwise kept in the archive.</p>
            </section>
          }
          @if (blocked().length > 0) {
            <section data-testid="delete-sessions-blocked">
              <h3 class="mt-3 mb-1 type-title-small">
                {{ sessionCount(blocked().length) }} cannot be deleted now
              </h3>
              <ul class="my-1 pl-5 wrap-anywhere">
                @for (entry of blocked(); track entry.id) {
                  <li>{{ entry.title }}: {{ entry.blocked }}</li>
                }
              </ul>
            </section>
          }
          <p class="text-on-surface-variant">
            Kept: their usage in the statistics, under their titles and
            repositories, and their pull requests on GitHub.
          </p>
        }
      }
      <div dialog-actions>
        @if (deleting()) {
          <button
            matButton
            type="button"
            [disabled]="stopping()"
            (click)="stopping.set(true)"
            data-testid="delete-sessions-stop"
          >
            {{ stopping() ? 'Stopping…' : 'Stop' }}
          </button>
        } @else {
          <button matButton type="button" (click)="close()">Cancel</button>
          <button
            matButton="filled"
            class="app-danger"
            type="button"
            [disabled]="!ready() || toDelete().length === 0"
            (click)="confirm()"
            data-testid="delete-sessions-confirm"
          >
            {{
              ready()
                ? 'Delete ' + sessionCount(toDelete().length)
                : 'Delete sessions'
            }}
          </button>
        }
      </div>
    </app-dialog>
  `,
})
export class DeleteSessionsDialog {
  private readonly api = inject(SessionsApi);
  private readonly toasts = inject(Toasts);
  private readonly dialog = viewChild.required(AppDialog);
  private destroyed = false;
  /** This dialog started the running deletion. */
  private started = false;
  private checking: Subscription | null = null;

  /** Emitted for each session once it is deleted. */
  readonly deleted = output<string>();
  /** Emitted when a run is over (all done, failed or stopped). */
  readonly finished = output<void>();

  protected readonly sessionCount = count;
  protected readonly open = signal(false);
  protected readonly sessions = signal<{ id: string; title: string }[]>([]);
  /** Results by session ID; `null`: the session is gone already. */
  protected readonly checked = signal(new Map<string, Checked | null>());
  protected readonly ready = computed(
    () => this.checked().size >= this.sessions().length,
  );
  private readonly present = computed(() =>
    this.sessions().flatMap(({ id }) => this.checked().get(id) ?? []),
  );
  protected readonly blocked = computed(() =>
    this.present().filter((entry) => entry.blocked !== null),
  );
  private readonly deletable = computed(() =>
    this.present().filter((entry) => entry.blocked === null),
  );
  protected readonly risky = computed(() =>
    this.deletable().filter(
      (entry) => !entry.preview || losesSomething(entry.preview),
    ),
  );
  protected readonly safe = computed(() =>
    this.deletable().filter((entry) => !this.risky().includes(entry)),
  );
  protected readonly acceptLoss = signal(false);
  protected readonly toDelete = computed(() =>
    this.acceptLoss() ? this.deletable() : this.safe(),
  );

  private readonly run = inject(SessionDeletionRun);
  protected readonly deleting = this.run.deleting;
  protected readonly stopping = this.run.stopping;
  protected readonly done = this.run.done;
  protected readonly total = this.run.total;
  /** Shows a deletion another dialog started: closes when it is over. */
  private readonly watching = signal(false);

  constructor() {
    effect(() => {
      if (this.watching() && !this.deleting()) {
        this.watching.set(false);
        this.close();
        this.finished.emit();
      }
    });
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.checking?.unsubscribe();
    });
  }

  /** Asks for these sessions; shows the running deletion if there is one. */
  show(sessions: readonly SessionDto[]): void {
    this.open.set(true);
    this.dialog().open();
    if (this.deleting()) {
      this.watching.set(!this.started);
      return;
    }
    this.sessions.set(
      sessions.map(({ id, title }) => ({
        id,
        title: title || 'Untitled session',
      })),
    );
    this.checked.set(new Map());
    this.acceptLoss.set(false);
    this.checking?.unsubscribe();
    this.checking = from(this.sessions())
      .pipe(
        mergeMap(
          ({ id, title }) =>
            this.api.deletionPreview(id).pipe(
              map((preview): [string, Checked] => [
                id,
                { id, title, preview, blocked: preview.blocked },
              ]),
              catchError((error: unknown) =>
                of<[string, Checked | null]>([
                  id,
                  isGone(error)
                    ? null
                    : {
                        id,
                        title,
                        preview: null,
                        blocked: errorMessage(error, 'It could not be read.'),
                      },
                ]),
              ),
            ),
          PREVIEWS_AT_ONCE,
        ),
      )
      .subscribe(([id, result]) =>
        this.checked.update((all) => new Map(all).set(id, result)),
      );
  }

  protected confirm(): void {
    const entries = this.toDelete();
    if (this.deleting() || entries.length === 0) {
      return;
    }
    const kept = this.risky().length + this.safe().length - entries.length;
    const risky = new Set(this.risky());
    const failures: string[] = [];
    let deleted = 0;
    this.total.set(entries.length);
    this.done.set(0);
    this.stopping.set(false);
    this.deleting.set(true);
    this.started = true;
    from(entries)
      .pipe(
        // Checked before each one: a stop lets the running one finish.
        concatMap((entry) =>
          this.stopping()
            ? EMPTY
            : this.api
                .deleteArchived(
                  entry.id,
                  risky.has(entry),
                  risky.has(entry)
                    ? (entry.preview?.secrets ?? []).map((secret) => secret.id)
                    : [],
                )
                .pipe(
                  map(() => true),
                  catchError((error: unknown) => {
                    if (isGone(error)) {
                      return of(true);
                    }
                    failures.push(
                      `${entry.title}: ${errorMessage(error, 'not deleted')}`,
                    );
                    return of(false);
                  }),
                  map((ok) => ({ id: entry.id, ok })),
                ),
        ),
      )
      .subscribe({
        next: ({ id, ok }) => {
          this.done.update((done) => Math.min(done + 1, entries.length - 1));
          if (ok) {
            deleted++;
            if (!this.destroyed) {
              this.deleted.emit(id);
            }
          }
        },
        complete: () => {
          const open = entries.length - deleted - failures.length;
          this.deleting.set(false);
          this.started = false;
          if (!this.destroyed) {
            this.close();
            this.finished.emit();
          }
          this.toasts.show({
            title: `${count(deleted)} deleted`,
            kind: failures.length > 0 ? 'error' : 'info',
            lines: [
              ...failures.slice(0, MAX_FAILURE_LINES),
              ...(failures.length > MAX_FAILURE_LINES
                ? [`… and ${failures.length - MAX_FAILURE_LINES} more failed`]
                : []),
              ...(open > 0 ? [`Stopped: ${count(open)} not deleted.`] : []),
              ...(kept > 0
                ? [`${count(kept)} with unsaved work or secrets kept.`]
                : []),
            ],
          });
        },
      });
  }

  protected close(): void {
    this.dialog().close();
    this.onClosed();
  }

  protected onClosed(): void {
    this.open.set(false);
    this.watching.set(false);
    this.checking?.unsubscribe();
    this.checking = null;
  }
}
