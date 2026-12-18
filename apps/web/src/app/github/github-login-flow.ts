import {
  Component,
  DestroyRef,
  inject,
  input,
  output,
  signal,
  type OnInit,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import type { GitHubLoginDto } from '@claude-remote-manager/shared-types';
import type { Observable, Subscription } from 'rxjs';
import { errorMessage } from '../repositories/repositories-api';
import { AppIcon } from '../ui/icon';
import { Toasts } from '../ui/toasts';
import { GitHubApi } from './github-api';

/** How often a running login is asked for its state. */
export const LOGIN_POLL_MS = 2000;

/**
 * The GitHub login from the Settings page: starts `gh auth login --web` on
 * the server, shows its one-time code and the page to enter it on, and
 * reports `loggedIn` when GitHub confirmed it.
 */
@Component({
  selector: 'app-github-login-flow',
  imports: [AppIcon, MatButtonModule],
  template: `
    @let login = state();
    @if (login?.status === 'starting') {
      <div class="flex flex-wrap items-center gap-2">
        <p class="m-0" data-testid="github-login-starting">
          Starting the login …
        </p>
        <button
          matButton
          type="button"
          (click)="cancel()"
          data-testid="github-login-cancel"
        >
          Cancel
        </button>
      </div>
    } @else if (login?.status === 'waiting') {
      <div class="flex flex-col gap-2" data-testid="github-login-flow">
        <p class="m-0">
          Open the login page, sign in to GitHub and enter this code there:
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <code
            class="type-title-large rounded-sm border border-outline-variant bg-surface-container-highest px-3 py-1.5 font-mono tracking-widest select-all"
            data-testid="github-login-code"
            >{{ login.userCode }}</code
          >
          <button
            type="button"
            class="icon-btn"
            title="Copy the code"
            (click)="copy(login.userCode)"
            data-testid="github-login-copy"
          >
            <app-icon name="copy" /><span class="sr-only">Copy the code</span>
          </button>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <a
            matButton="tonal"
            [href]="login.url"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="github-login-url"
            >Open login page</a
          >
          <button
            matButton
            type="button"
            (click)="cancel()"
            data-testid="github-login-cancel"
          >
            Cancel
          </button>
        </div>
        <p class="m-0 text-on-surface-variant">
          Waiting for the login to complete …
        </p>
      </div>
    } @else {
      @if (login?.status === 'done') {
        <p class="m-0 text-on-surface-variant" data-testid="github-login-done">
          Logged in; git in sessions uses this login for HTTPS.
        </p>
      } @else if (login?.status === 'failed') {
        <p
          class="m-0 text-error wrap-anywhere"
          data-testid="github-login-error"
        >
          @if (login.error?.startsWith('logged in')) {
            {{ capitalized(login.error) }}
          } @else {
            The login failed{{ login.error ? ': ' + login.error : '.' }}
          }
        </p>
      }
      <div>
        <button
          [matButton]="prominent() ? 'filled' : 'outlined'"
          type="button"
          [disabled]="busy()"
          (click)="start()"
          data-testid="github-login-start"
        >
          {{ prominent() ? 'Log in to GitHub' : 'Log in again' }}
        </button>
      </div>
    }
  `,
})
export class GitHubLoginFlow implements OnInit {
  private readonly api = inject(GitHubApi);
  private readonly toasts = inject(Toasts);

  /** There is no usable login: the button is the card's main action. */
  readonly prominent = input(false);
  readonly loggedIn = output<void>();

  protected readonly state = signal<GitHubLoginDto | null>(null);
  protected readonly busy = signal(false);
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The poll on its way; a newer request makes its answer stale. */
  private poll: Subscription | null = null;
  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.stopPolling();
    });
  }

  ngOnInit(): void {
    // A login started earlier (another tab, a reload) shows here too.
    this.poll = this.api.loginState().subscribe({
      next: (state) => this.show(state, false),
      error: () => undefined,
    });
  }

  protected start(): void {
    this.call(this.api.startLogin(), 'The login could not be started');
  }

  protected cancel(): void {
    this.call(this.api.cancelLogin(), 'The login could not be cancelled');
  }

  protected capitalized(text: string | null): string {
    return text ? text[0].toUpperCase() + text.slice(1) : '';
  }

  protected copy(code: string | null): void {
    if (!code) {
      return;
    }
    void navigator.clipboard?.writeText(code).then(
      () => this.toasts.show({ title: 'Code copied' }),
      () =>
        this.toasts.show({
          title: 'The code could not be copied',
          kind: 'error',
        }),
    );
  }

  private call(request: Observable<GitHubLoginDto>, failure: string): void {
    this.stopPolling();
    this.busy.set(true);
    request.subscribe({
      next: (state) => {
        this.busy.set(false);
        this.show(state, true);
      },
      error: (error: unknown) => {
        this.busy.set(false);
        this.toasts.show({
          title: errorMessage(error, failure),
          kind: 'error',
        });
      },
    });
  }

  /**
   * Shows a state and polls while the login runs; `fresh` once this page
   * took part in it, so that only its end reports `loggedIn`.
   */
  private show(state: GitHubLoginDto, fresh: boolean): void {
    if (this.destroyed) {
      return;
    }
    const running = state.status === 'starting' || state.status === 'waiting';
    if (!fresh && !running) {
      // An old result of an earlier login: not news.
      this.state.set(null);
      return;
    }
    const previous = this.state();
    this.state.set(state);
    this.stopPolling();
    if (running) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.poll = this.api.loginState().subscribe({
          next: (next) => this.show(next, true),
          error: () => this.show(state, true),
        });
      }, LOGIN_POLL_MS);
    } else if (state.status === 'done' && previous?.status !== 'done') {
      this.loggedIn.emit();
    } else if (
      state.status === 'failed' &&
      state.error?.startsWith('logged in')
    ) {
      // Logged in, only git's setup failed: the status changed all the same.
      this.loggedIn.emit();
    }
  }

  private stopPolling(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.poll?.unsubscribe();
    this.poll = null;
  }
}
