import {
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import type {
  RemoteSessionDto,
  RemoteSessionsResponse,
} from '@claude-remote-manager/shared-types';
import { AppDatePipe } from '../ui/dates';
import { AppIcon } from '../ui/icon';
import { STATUS_KIND_CLASS, StatusDot } from '../ui/status-badge';
import { RemoteControlApi } from './remote-control-api';
import { REMOTE_STATE_KIND, REMOTE_STATE_LABEL } from './remote-session-state';

/** How often the list is read again while the page is visible. */
export const REMOTE_LIST_INTERVAL_MS = 15_000;

/**
 * The section "Remote Control" of the session list: Claude Code sessions
 * running elsewhere that the app's accounts can reach. Reads them itself,
 * again and again while the page is visible. Shows nothing while Remote
 * Control is off or no session is connected.
 */
@Component({
  selector: 'app-remote-sessions',
  host: { class: 'contents' },
  imports: [AppDatePipe, AppIcon, RouterLink, StatusDot],
  template: `
    @if (sessions().length > 0 || problems().length > 0) {
      <section
        class="flex flex-col gap-1.5"
        aria-labelledby="remote-sessions-title"
        data-testid="remote-sessions"
      >
        <h2
          id="remote-sessions-title"
          [attr.aria-level]="headingLevel()"
          class="m-0 mt-3 flex min-w-0 items-center gap-2 type-title-small text-on-surface [--app-icon-size:16px]"
        >
          <app-icon class="text-on-surface-variant" name="terminal" />
          <span>Remote Control</span>
          @if (sessions().length > 0) {
            <span class="type-body-small text-on-surface-variant tabular-nums"
              ><span class="sr-only">, </span>{{ sessions().length
              }}<span class="sr-only"> sessions</span></span
            >
          }
        </h2>
        @for (problem of problems(); track problem.accountId) {
          <p class="hint-text wrap-anywhere" data-testid="remote-problem">
            {{ problem.accountName }}: {{ problem.message }}
          </p>
        }
        @if (sessions().length > 0) {
          <div class="card-list max-sm:mx-[calc(8px-var(--app-gutter))]">
            @for (session of sessions(); track session.id) {
              @let active = session.id === activeId();
              <a
                class="grid grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 px-3 py-2.5"
                [class]="
                  active
                    ? 'bg-secondary-container shadow-[inset_3px_0_0_var(--mat-sys-primary)]'
                    : 'hover:bg-surface-container'
                "
                [attr.aria-current]="active ? 'page' : null"
                [routerLink]="['/remote', session.accountId, session.id]"
                data-testid="remote-session"
              >
                <app-status-dot
                  class="col-start-1 row-start-1 justify-self-center"
                  [kind]="kind[session.state]"
                />
                <span
                  class="col-start-2 row-start-1 truncate type-title-small"
                  >{{ session.title || 'Untitled session' }}</span
                >
                <time
                  class="col-start-3 row-start-1 type-body-small whitespace-nowrap text-on-surface-variant tabular-nums"
                  [attr.datetime]="session.updatedAt"
                  [title]="session.updatedAt | appDate"
                  >{{ session.updatedAt | appDate: 'relative' : now() }}</time
                >
                <span
                  class="col-start-2 col-end-4 row-start-2 flex min-w-0 items-center gap-2 overflow-hidden type-body-small whitespace-nowrap text-on-surface-variant"
                >
                  <span
                    [class]="
                      session.state === 'running'
                        ? 'state'
                        : kindClass[kind[session.state]]
                    "
                    data-testid="remote-state"
                    >{{ label[session.state] }}</span
                  >
                  @if (detail(session); as text) {
                    <span class="min-w-0 truncate">{{ text }}</span>
                  }
                </span>
              </a>
            }
          </div>
        }
      </section>
    }
  `,
})
export class RemoteSessions implements OnInit {
  private readonly api = inject(RemoteControlApi);
  private readonly destroyRef = inject(DestroyRef);

  /** The remote session open beside the list. */
  readonly activeId = input<string | null>(null);
  readonly headingLevel = input(2);
  /** The time the relative times count from. */
  readonly now = input(Date.now());

  protected readonly kind = REMOTE_STATE_KIND;
  protected readonly label = REMOTE_STATE_LABEL;
  protected readonly kindClass = STATUS_KIND_CLASS;

  private readonly response = signal<RemoteSessionsResponse | null>(null);
  protected readonly sessions = computed(() => this.response()?.sessions ?? []);
  protected readonly problems = computed(() => this.response()?.problems ?? []);
  private loading = false;

  ngOnInit(): void {
    this.load();
    const refresh = () => {
      if (document.visibilityState === 'visible') {
        this.load();
      }
    };
    const timer = setInterval(() => {
      // Turned on elsewhere: found when the page is opened again.
      if (this.response()?.enabled !== false) {
        refresh();
      }
    }, REMOTE_LIST_INTERVAL_MS);
    document.addEventListener('visibilitychange', refresh);
    this.destroyRef.onDestroy(() => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    });
  }

  /** What it waits for or did last, else where it works. */
  protected detail(session: RemoteSessionDto): string | null {
    return session.pendingAction ?? session.statusLine ?? session.repository;
  }

  private load(): void {
    if (this.loading) {
      return;
    }
    this.loading = true;
    this.api
      .sessions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.loading = false;
          this.response.set(response);
        },
        // The last list stays; the shell says when the server is away.
        error: () => (this.loading = false),
      });
  }
}
