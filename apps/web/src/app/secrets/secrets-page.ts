import { TextFieldModule } from '@angular/cdk/text-field';
import {
  Component,
  computed,
  inject,
  signal,
  viewChild,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { RouterLink } from '@angular/router';
import {
  MAX_SECRET_DESCRIPTION_LENGTH,
  MAX_SECRET_VALUE_LENGTH,
  secretNameProblem,
  type SaveSecretRequest,
  type SecretDto,
} from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import { AppDialog } from '../ui/dialog';
import { AppIcon } from '../ui/icon';
import { AppPageBar } from '../ui/page-bar';
import { Toasts } from '../ui/toasts';
import { SecretsApi } from './secrets-api';

/** The form of one secret. */
interface SecretDraft {
  name: string;
  description: string;
  /** The new value; `null` keeps the stored one (existing secrets only). */
  value: string | null;
}

/**
 * Secrets sessions get on request (the agent's tool `read_secret`, which
 * asks the user every time unless allowed for the session): a list, the
 * form of one secret (new or existing; a stored value is never shown, only
 * replaced) and deleting after confirmation. Lazy-loaded.
 */
@Component({
  selector: 'app-secrets-page',
  host: { class: 'app-page [--app-page-max:860px]' },
  imports: [
    AppDialog,
    AppIcon,
    AppPageBar,
    FormsModule,
    MatButtonModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    RouterLink,
    TextFieldModule,
  ],
  templateUrl: './secrets-page.html',
})
export class SecretsPage implements OnInit {
  private readonly api = inject(SecretsApi);
  private readonly toasts = inject(Toasts);
  private readonly deleteDialog = viewChild.required(AppDialog);

  protected readonly maxDescription = MAX_SECRET_DESCRIPTION_LENGTH;
  protected readonly secrets = signal<SecretDto[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  /** The secret being edited: an ID, `new`, or `null` (the list). */
  protected readonly editing = signal<string | null>(null);
  protected readonly edited = computed(() => {
    const id = this.editing();
    return id && id !== 'new'
      ? (this.secrets().find((entry) => entry.id === id) ?? null)
      : null;
  });
  protected readonly draft = signal<SecretDraft>({
    name: '',
    description: '',
    value: '',
  });
  protected readonly attempted = signal(false);
  /** The value being typed is shown (else hidden like a password). */
  protected readonly reveal = signal(false);
  protected readonly saving = signal(false);
  protected readonly saveError = signal<string | null>(null);
  protected readonly nameProblem = computed(() =>
    secretNameProblem(this.draft().name.trim()),
  );
  protected readonly valueProblem = computed(() => {
    const value = this.draft().value;
    if (value === null) {
      return null;
    }
    if (value.length === 0) {
      return 'A value is required';
    }
    return value.length > MAX_SECRET_VALUE_LENGTH
      ? `At most ${MAX_SECRET_VALUE_LENGTH} characters`
      : null;
  });
  protected readonly deleting = signal<SecretDto | null>(null);
  /** The sessions could not be read again: the server decides. */
  protected readonly sessionsUnsure = signal(false);
  /** Sessions that keep the secret from being deleted. */
  protected readonly activeSessions = computed(() =>
    (this.deleting()?.sessions ?? []).filter((session) => !session.archived),
  );
  protected readonly deleteBusy = signal(false);
  protected readonly deleteError = signal<string | null>(null);

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.api.list().subscribe({
      next: ({ secrets }) => {
        this.secrets.set(secrets);
        this.loading.set(false);
      },
      error: (error: unknown) => {
        this.loading.set(false);
        this.error.set(errorMessage(error, 'The secrets could not be loaded.'));
      },
    });
  }

  protected heading(): string {
    const id = this.editing();
    if (id === 'new') {
      return 'New secret';
    }
    return this.edited()?.name ?? 'Secrets';
  }

  protected edit(id: string): void {
    const secret =
      id === 'new' ? null : this.secrets().find((entry) => entry.id === id);
    this.draft.set({
      name: secret?.name ?? '',
      description: secret?.description ?? '',
      value: secret ? null : '',
    });
    this.attempted.set(false);
    this.reveal.set(false);
    this.saveError.set(null);
    this.saving.set(false);
    this.editing.set(id);
    window.scrollTo?.({ top: 0 });
  }

  protected change(patch: Partial<SecretDraft>): void {
    this.draft.update((draft) => ({ ...draft, ...patch }));
  }

  protected save(): void {
    this.attempted.set(true);
    if (this.nameProblem() || this.valueProblem() || this.saving()) {
      return;
    }
    const draft = this.draft();
    const request: SaveSecretRequest = {
      name: draft.name.trim(),
      description: draft.description.trim() || null,
      ...(draft.value === null ? {} : { value: draft.value }),
    };
    const id = this.editing();
    const wasNew = id === 'new';
    this.saving.set(true);
    this.saveError.set(null);
    const call =
      id && !wasNew ? this.api.update(id, request) : this.api.create(request);
    call.subscribe({
      next: (secret) => {
        this.saving.set(false);
        this.editing.set(null);
        this.toasts.show({
          title: wasNew
            ? `Secret ${secret.name} created`
            : `Secret ${secret.name} saved`,
        });
        this.load();
      },
      error: (error: unknown) => {
        this.saving.set(false);
        this.saveError.set(errorMessage(error, 'The secret was not saved.'));
      },
    });
  }

  protected askDelete(secret: SecretDto): void {
    this.deleting.set(secret);
    this.deleteBusy.set(false);
    this.deleteError.set(null);
    this.sessionsUnsure.set(false);
    this.deleteDialog().open();
    // Its sessions may have been archived or continued since the list loaded.
    this.api.get(secret.id).subscribe({
      next: (current) => {
        this.secrets.update((list) =>
          list.map((entry) => (entry.id === current.id ? current : entry)),
        );
        if (this.deleting()?.id === current.id) {
          this.deleting.set(current);
        }
      },
      error: () => {
        if (this.deleting()?.id === secret.id) {
          this.sessionsUnsure.set(true);
        }
      },
    });
  }

  protected closeDelete(): void {
    this.deleteDialog().close();
  }

  protected confirmDelete(): void {
    const secret = this.deleting();
    if (!secret) {
      return;
    }
    this.deleteBusy.set(true);
    this.deleteError.set(null);
    this.api.delete(secret.id).subscribe({
      next: () => {
        this.deleteDialog().close();
        this.deleting.set(null);
        this.secrets.update((list) =>
          list.filter((entry) => entry.id !== secret.id),
        );
        if (this.editing() === secret.id) {
          this.editing.set(null);
        }
        this.toasts.show({ title: `Secret ${secret.name} deleted` });
      },
      error: (error: unknown) => {
        this.deleteBusy.set(false);
        this.deleteError.set(
          errorMessage(error, 'The secret was not deleted.'),
        );
      },
    });
  }
}
