import { Component, computed, inject, input, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { firstValueFrom } from 'rxjs';
import {
  secretTextToCopy,
  type SessionSecretDto,
  type SessionSecretValue,
} from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import { formatSize } from '../shown-files/shown-files-api';
import { Toasts } from '../ui/toasts';
import { SessionSecretsApi } from './session-secrets-api';

/** The bytes of a fetched value, as they were in the agent's file. */
export function secretBytes(
  secret: SessionSecretValue,
): Uint8Array<ArrayBuffer> {
  return secret.encoding === 'base64'
    ? Uint8Array.from(atob(secret.value), (char) => char.charCodeAt(0))
    : new TextEncoder().encode(secret.value);
}

/**
 * A secret of a session: name, what it is and its state. A value the agent
 * handed over can be copied, shown or downloaded; it is fetched only then
 * and kept only while it is shown. Used in the history and the session's
 * details.
 */
@Component({
  selector: 'app-session-secret-card',
  imports: [MatButtonModule],
  host: { class: 'block' },
  template: `
    @let s = secret();
    <div class="item-card" data-testid="session-secret">
      <div class="flex min-w-0 flex-[1_1_200px] flex-col">
        <span class="font-mono font-medium wrap-anywhere">{{ s.name }}</span>
        @if (s.description) {
          <span class="hint-text wrap-anywhere">{{ s.description }}</span>
        }
        <span class="hint-text" data-testid="session-secret-state">{{
          state()
        }}</span>
      </div>
      <div class="flex flex-wrap gap-1">
        @if (available() && s.origin === 'agent') {
          @if (!s.binary) {
            <button
              matButton
              type="button"
              [disabled]="busy()"
              (click)="copy()"
              data-testid="session-secret-copy"
            >
              Copy
            </button>
            <button
              matButton
              type="button"
              [disabled]="busy()"
              (click)="toggle()"
              data-testid="session-secret-show"
            >
              {{ shown() === null ? 'Show' : 'Hide' }}
            </button>
          }
          <button
            matButton
            type="button"
            [disabled]="busy()"
            (click)="download()"
            data-testid="session-secret-download"
          >
            Download
          </button>
        }
        <ng-content />
      </div>
      @if (available() && shown() !== null) {
        <!-- prettier-ignore -->
        <pre class="m-0 max-h-60 w-full overflow-auto type-code whitespace-pre-wrap wrap-anywhere select-all" data-testid="session-secret-value">{{ shown() }}</pre>
      }
    </div>
  `,
})
export class SessionSecretCard {
  private readonly api = inject(SessionSecretsApi);
  private readonly toasts = inject(Toasts);

  readonly sessionId = input.required<string>();
  readonly secret = input.required<SessionSecretDto>();
  /** It still exists (the history also shows replaced and removed ones). */
  readonly available = input(true);

  protected readonly busy = signal(false);
  protected readonly shown = signal<string | null>(null);
  protected readonly state = computed(() => {
    const secret = this.secret();
    if (!this.available()) {
      return 'Replaced or removed';
    }
    const size = secret.binary
      ? formatSize(secret.length)
      : `${secret.length} characters`;
    const state =
      secret.origin === 'user'
        ? 'entered by you'
        : secret.retrievedAt
          ? 'only in this session'
          : 'not saved by you yet';
    return `${size} · ${secret.keptAs ? `kept as app-wide secret ${secret.keptAs}` : state}`;
  });

  protected async copy(): Promise<void> {
    const text = this.fetch().then((value) => secretTextToCopy(value.value));
    // Reported below; the clipboard may not wait for it.
    text.catch(() => undefined);
    try {
      await writeClipboard(text);
      this.toasts.show({ title: `${this.secret().name} copied` });
    } catch {
      // Shown instead, to select it by hand (or the fetch failed).
      await text.then(
        (value) => {
          this.shown.set(value);
          this.toasts.show({
            title: 'It could not be copied; select the value shown instead',
            kind: 'error',
          });
        },
        (error: unknown) => this.failed(error),
      );
    }
  }

  protected async toggle(): Promise<void> {
    if (this.shown() !== null) {
      this.shown.set(null);
      return;
    }
    try {
      this.shown.set(secretTextToCopy((await this.fetch()).value));
    } catch (error) {
      this.failed(error);
    }
  }

  protected async download(): Promise<void> {
    try {
      const url = URL.createObjectURL(
        new Blob([secretBytes(await this.fetch())], {
          type: 'application/octet-stream',
        }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = this.secret().fileName ?? this.secret().name;
      link.click();
      // The browser read it by then.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      this.failed(error);
    }
  }

  private async fetch(): Promise<SessionSecretValue> {
    this.busy.set(true);
    try {
      return await firstValueFrom(
        this.api.value(this.sessionId(), this.secret().id),
      );
    } finally {
      this.busy.set(false);
    }
  }

  private failed(error: unknown): void {
    this.toasts.show({
      title: errorMessage(error, 'The secret could not be read.'),
      kind: 'error',
    });
  }
}

/**
 * Copies a text that is still being fetched. Safari allows writing only
 * right after the click, so it gets the promise.
 */
async function writeClipboard(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
    const blob = text.then(
      (value) => new Blob([value], { type: 'text/plain' }),
    );
    blob.catch(() => undefined);
    await navigator.clipboard.write([
      new ClipboardItem({ 'text/plain': blob }),
    ]);
    return;
  }
  const value = await text;
  if (!navigator.clipboard) {
    throw new Error('No clipboard');
  }
  await navigator.clipboard.writeText(value);
}
