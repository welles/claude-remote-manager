import { Component, computed, input, model } from '@angular/core';
import { MatCheckboxModule } from '@angular/material/checkbox';
import type { SessionSecretDto } from '@claude-remote-manager/shared-types';

/**
 * Warns that a session's own secrets are lost and asks to accept it, in the
 * dialogs that clean up, archive or delete a session. Values the agent
 * handed over that the user never fetched stand out.
 */
@Component({
  selector: 'app-session-secret-loss',
  imports: [MatCheckboxModule],
  host: { class: 'block' },
  template: `
    <section
      class="my-3 rounded-md border border-error px-3 py-2"
      data-testid="secret-loss"
    >
      <h3 class="m-0 type-title-small text-error">
        Secrets of this session are lost for good
      </h3>
      <ul class="my-1 pl-5 wrap-anywhere">
        @for (secret of secrets(); track secret.id) {
          <li>
            <code>{{ secret.name }}</code>
            @if (secret.origin === 'agent' && !secret.retrievedAt) {
              <strong class="text-error" data-testid="secret-never-saved">
                – you never copied or downloaded it</strong
              >
            }
          </li>
        }
      </ul>
      <p class="hint-text my-1">
        To save {{ single() ? 'it' : 'them' }}, copy or keep
        {{ single() ? 'it' : 'them' }} under "Secrets of this session" in the
        session details first.
      </p>
      <mat-checkbox
        [checked]="accepted()"
        (change)="accepted.set($event.checked)"
        data-testid="accept-secret-loss"
        >I accept losing
        {{ single() ? 'this secret' : 'these secrets' }}</mat-checkbox
      >
    </section>
  `,
})
export class SessionSecretLoss {
  readonly secrets = input.required<SessionSecretDto[]>();
  readonly accepted = model(false);
  protected readonly single = computed(() => this.secrets().length === 1);
}
