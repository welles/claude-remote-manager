import {
  Component,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import {
  MAX_SECRET_DESCRIPTION_LENGTH,
  secretNameProblem,
  type SessionDto,
  type SessionSecretDto,
} from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import { AppDialog } from '../ui/dialog';
import { Toasts } from '../ui/toasts';
import { SessionSecretCard } from './session-secret-card';
import { SessionSecretsApi } from './session-secrets-api';

/**
 * The session's own secrets in its details: those the user entered and
 * those the agent handed over, each with "Keep…" to store it as an
 * app-wide secret, which outlives the session.
 */
@Component({
  selector: 'app-session-secrets-panel',
  host: { class: 'block' },
  imports: [
    AppDialog,
    FormsModule,
    MatButtonModule,
    MatFormFieldModule,
    MatInputModule,
    SessionSecretCard,
  ],
  template: `
    <section class="flex flex-col gap-1.5" data-testid="session-secrets">
      <h3 class="app-section-label m-0">Secrets of this session</h3>
      <p class="hint-text mb-1">
        Lost when the session is cleaned up or deleted, unless you keep them.
      </p>
      @for (secret of secrets(); track secret.id) {
        <app-session-secret-card [sessionId]="sessionId()" [secret]="secret">
          @if (!secret.keptAs && !secret.binary) {
            <button
              matButton
              type="button"
              title="Keep it as an app-wide secret"
              (click)="ask(secret)"
              data-testid="session-secret-keep"
            >
              Keep…
            </button>
          }
        </app-session-secret-card>
      }
    </section>
    <app-dialog
      heading="Keep as an app-wide secret?"
      testId="keep-secret-dialog"
      (closed)="keeping.set(null)"
    >
      @if (keeping()) {
        <form
          id="keep-secret-form"
          class="flex flex-col gap-3 pt-2"
          (ngSubmit)="keep()"
        >
          <p class="m-0 text-on-surface-variant">
            It stays on the Secrets page after this session. Other sessions can
            ask you for it.
          </p>
          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Name</mat-label>
            <input
              matInput
              name="name"
              [(ngModel)]="name"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              data-testid="keep-secret-name"
            />
          </mat-form-field>
          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Description</mat-label>
            <input
              matInput
              name="description"
              [(ngModel)]="description"
              [maxlength]="maxDescription"
              autocomplete="off"
              data-testid="keep-secret-description"
            />
          </mat-form-field>
          @if (nameProblem() ?? error(); as text) {
            <p class="m-0 text-error wrap-anywhere" role="alert">{{ text }}</p>
          }
        </form>
      }
      @if (keeping()) {
        <div dialog-actions>
          <button matButton type="button" (click)="dialog().close()">
            Cancel
          </button>
          <button
            matButton="filled"
            type="submit"
            form="keep-secret-form"
            [disabled]="busy() || nameProblem() !== null"
            data-testid="keep-secret-confirm"
          >
            Keep
          </button>
        </div>
      }
    </app-dialog>
  `,
})
export class SessionSecretsPanel {
  private readonly api = inject(SessionSecretsApi);
  private readonly toasts = inject(Toasts);
  protected readonly dialog = viewChild.required(AppDialog);

  readonly sessionId = input.required<string>();
  readonly secrets = input.required<SessionSecretDto[]>();
  readonly changed = output<SessionDto>();

  protected readonly maxDescription = MAX_SECRET_DESCRIPTION_LENGTH;
  protected readonly keeping = signal<SessionSecretDto | null>(null);
  protected readonly name = signal('');
  protected readonly description = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly nameProblem = computed(() =>
    secretNameProblem(this.name().trim()),
  );

  protected ask(secret: SessionSecretDto): void {
    this.name.set(secret.name);
    this.description.set(secret.description ?? '');
    this.error.set(null);
    this.busy.set(false);
    this.keeping.set(secret);
    this.dialog().open();
  }

  protected keep(): void {
    const secret = this.keeping();
    if (!secret || this.busy() || this.nameProblem()) {
      return;
    }
    const name = this.name().trim();
    this.busy.set(true);
    this.error.set(null);
    this.api
      .keep(this.sessionId(), secret.id, {
        name,
        description: this.description().trim() || null,
      })
      .subscribe({
        next: (session) => {
          this.busy.set(false);
          this.dialog().close();
          this.toasts.show({ title: `Kept as app-wide secret ${name}` });
          this.changed.emit(session);
        },
        error: (error: unknown) => {
          this.busy.set(false);
          this.error.set(errorMessage(error, 'It could not be kept.'));
        },
      });
  }
}
