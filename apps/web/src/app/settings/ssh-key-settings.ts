import {
  Component,
  computed,
  inject,
  input,
  signal,
  type OnInit,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import type { Subscription } from 'rxjs';
import type { SshKeyDto } from '@claude-remote-manager/shared-types';
import type { Observable } from 'rxjs';
import { errorMessage } from '../repositories/repositories-api';
import { AppIcon } from '../ui/icon';
import { Toasts } from '../ui/toasts';
import { SshKeyApi } from './ssh-key-api';

/**
 * The SSH key of the server's user (`~/.ssh/id_ed25519`, also the one
 * sessions use): create it, copy the public key for devices, add it to
 * GitHub.
 */
@Component({
  selector: 'app-ssh-key-settings',
  imports: [AppIcon, MatButtonModule, MatProgressBarModule],
  template: `
    @if (error(); as message) {
      <p class="text-error" data-testid="ssh-key-error">{{ message }}</p>
    } @else if (key(); as key) {
      @if (!key.exists) {
        <p class="text-on-surface-variant" data-testid="ssh-key-missing">
          There is no SSH key yet. Sessions use it for git over SSH and to log
          in to devices of your network.
        </p>
      } @else if (key.publicKey; as publicKey) {
        <p class="m-0 text-on-surface-variant">
          Add the public key on devices sessions should reach
          (<code>~/.ssh/authorized_keys</code>).
        </p>
        <div class="mt-2 flex items-start gap-2">
          <code
            class="min-w-0 flex-1 rounded-sm border border-outline-variant bg-surface-container-highest px-2 py-1 font-mono text-xs break-all select-all"
            data-testid="ssh-key-public"
            >{{ publicKey }}</code
          >
          <button
            type="button"
            class="icon-btn"
            title="Copy the public key"
            (click)="copy(publicKey)"
            data-testid="ssh-key-copy"
          >
            <app-icon name="copy" /><span class="sr-only"
              >Copy the public key</span
            >
          </button>
        </div>
        <dl class="fact-grid mt-2">
          <dt>File</dt>
          <dd class="wrap-anywhere">{{ key.path }}</dd>
          @if (key.fingerprint) {
            <dt>Fingerprint</dt>
            <dd class="wrap-anywhere" data-testid="ssh-key-fingerprint">
              {{ key.fingerprint }}
            </dd>
          }
          <dt>GitHub</dt>
          <dd data-testid="ssh-key-github">
            @if (key.onGitHub === true && key.gitHubTrusted) {
              added
            } @else if (key.onGitHub === true) {
              added; GitHub's host keys are not in known_hosts yet
            } @else if (key.onGitHub === false) {
              not added
            } @else {
              <span
                [class.text-error]="key.gitHubProblem !== 'GitHub is off'"
                >{{ key.gitHubProblem ?? 'unknown' }}</span
              >
            }
          </dd>
        </dl>
      } @else {
        <p class="text-error" data-testid="ssh-key-broken">
          {{ key.path }} exists, but {{ key.gitHubProblem }}.
        </p>
      }
      @if (busy()) {
        <mat-progress-bar mode="indeterminate" />
      }
    } @else {
      <mat-progress-bar mode="indeterminate" />
    }
  `,
  host: { class: 'block' },
})
export class SshKeySettings implements OnInit {
  private readonly api = inject(SshKeyApi);
  private readonly toasts = inject(Toasts);

  /** GitHub is usable: the key can be added there. */
  readonly gitHub = input(false);

  readonly key = signal<SshKeyDto | null>(null);
  protected readonly error = signal<string | null>(null);
  readonly busy = signal(false);
  /** The key is missing on GitHub, or GitHub's host keys are not trusted. */
  readonly gitHubPending = computed(() => {
    const key = this.key();
    return (
      !!key?.publicKey &&
      (key.onGitHub === false || (key.onGitHub === true && !key.gitHubTrusted))
    );
  });
  /** The load on its way; a newer one replaces it. */
  private loading: Subscription | null = null;

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.error.set(null);
    this.loading?.unsubscribe();
    this.loading = this.api.status().subscribe({
      next: (key) => this.key.set(key),
      error: (error: unknown) =>
        this.error.set(errorMessage(error, 'The SSH key could not be loaded.')),
    });
  }

  create(): void {
    this.call(
      this.api.create(),
      'The SSH key could not be created',
      'SSH key created',
    );
  }

  addToGitHub(): void {
    this.call(
      this.api.addToGitHub(),
      'The SSH key could not be added to GitHub',
      'SSH key added to GitHub',
    );
  }

  protected copy(text: string): void {
    void navigator.clipboard?.writeText(text).then(
      () => this.toasts.show({ title: 'Public key copied' }),
      () =>
        this.toasts.show({
          title: 'The public key could not be copied',
          kind: 'error',
        }),
    );
  }

  private call(
    request: Observable<SshKeyDto>,
    failure: string,
    success: string,
  ): void {
    this.loading?.unsubscribe();
    this.busy.set(true);
    request.subscribe({
      next: (key) => {
        this.busy.set(false);
        this.key.set(key);
        this.toasts.show({ title: success });
      },
      error: (error: unknown) => {
        this.busy.set(false);
        this.toasts.show({
          title: errorMessage(error, failure),
          kind: 'error',
        });
        this.load();
      },
    });
  }
}
