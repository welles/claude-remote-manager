import {
  DestroyRef,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
  untracked,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { RouterLink } from '@angular/router';
import {
  PERMISSION_MODE_INFO,
  DANGEROUS_PERMISSION_MODES,
  DEFAULT_ENGINE,
  ENGINE_DEFAULT_PERMISSION_MODE,
  ENGINE_PROVIDERS,
  ACCOUNT_PROVIDER_LABELS,
  type AccountDto,
  type AgentEngineId,
  type CreateSessionRequest,
  type EnvironmentDto,
  type RepositoryBranchesResponse,
  type RepositoryDto,
  type SessionDto,
  type SessionPermissionMode,
} from '@claude-remote-manager/shared-types';
import { AppIcon } from '../ui/icon';
import { ReferenceAutocomplete } from '../github-references/reference-autocomplete';
import { ReferenceChips } from '../github-references/reference-chips';
import { ReferenceSuggestions } from '../github-references/reference-suggestions';
import { DraftReferences } from '../github-references/draft-references';
import {
  qualifyReference,
  type ReferenceOptions,
} from '../github-references/references';
import {
  RepositoriesApi,
  errorMessage,
} from '../repositories/repositories-api';
import { RepositoryField } from '../repositories/repository-field';
import { ModelsStore } from './models-store';
import { AccountsStore } from '../accounts/accounts-store';
import { EnginesStore, agentName } from '../engines/engines-store';
import {
  AttachmentDrafts,
  attachedFiles,
} from '../attachments/attachment-drafts';
import { AttachmentsApi } from '../attachments/attachments-api';
import { DraftImages } from '../attachments/draft-images';
import { MarkdownEditor } from '../markdown/markdown-editor';
import {
  FormattingToolbarPreference,
  MarkdownToolbar,
} from '../markdown/markdown-toolbar';
import { SessionsApi } from './sessions-api';
import { UnsavedWork } from '../pwa/unsaved-work';
import { EnvironmentsApi } from '../environments/environments-api';

/** The choices of permission modes, in the engine's order. */
export function permissionModeOptions(
  modes: readonly SessionPermissionMode[],
): {
  value: SessionPermissionMode;
  label: string;
  description: string;
  dangerous: boolean;
}[] {
  return modes.map((mode) => ({
    value: mode,
    ...PERMISSION_MODE_INFO[mode],
    dangerous: DANGEROUS_PERMISSION_MODES.includes(mode),
  }));
}

/**
 * The mode new sessions of an engine start in: Claude Code's in `auto`
 * (the owner's choice), the others in their engine's default.
 */
export function initialPermissionMode(
  engine: AgentEngineId,
): SessionPermissionMode {
  return engine === 'claude-code'
    ? 'auto'
    : ENGINE_DEFAULT_PERMISSION_MODE[engine];
}

/** Same rule as the API: letters, digits, `.`, `_`, `-`. */
export const PROJECT_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/**
 * Where the session works: a main repository (or local project), a new
 * local project, or an empty scratch directory without repository.
 */
export type SessionMode = 'repository' | 'project' | 'scratch';

/** A repository of the new session; `baseBranch: ''` uses the default. */
export interface RepositoryChoice {
  repositoryId: string;
  baseBranch: string;
  /** Stable identity of the row (its fields keep their state on edits). */
  key: number;
}

let nextChoiceKey = 0;

/**
 * The account's 5-hour or weekly limit is known to be used up until a
 * reset still ahead (as the server's `LimitsService.exhaustedUntil`).
 */
export function limitExhausted(account: AccountDto, now: number): boolean {
  return account.limits.windows.some(
    (window) =>
      (window.type === 'five_hour' || window.type === 'seven_day') &&
      window.resetsAt !== null &&
      Date.parse(window.resetsAt) > now &&
      ((window.utilization !== null && window.utilization >= 100) ||
        (window.source === 'stream' && window.status === 'rejected')),
  );
}

const emptyChoice = (): RepositoryChoice => ({
  repositoryId: '',
  baseBranch: '',
  key: ++nextChoiceKey,
});

/** Content shared to the app (share target) for a new session. */
export interface SessionPrefill {
  prompt: string;
  /** Images, uploaded like attached ones. */
  files: File[];
}

/**
 * Form for a new session: the prompt, where the session works (a main
 * repository or a new project, plus further repositories, each optionally
 * with a base branch) and the model.
 */
@Component({
  selector: 'app-new-session-form',
  imports: [
    DraftImages,
    FormsModule,
    MatButtonModule,
    AppIcon,
    MarkdownEditor,
    MarkdownToolbar,
    MatFormFieldModule,
    MatInputModule,
    MatSelectModule,
    ReferenceChips,
    RepositoryField,
    ReferenceSuggestions,
    RouterLink,
  ],
  templateUrl: './new-session-form.html',
})
export class NewSessionForm implements OnInit {
  private readonly sessionsApi = inject(SessionsApi);
  private readonly repositoriesApi = inject(RepositoriesApi);
  private readonly modelsStore = inject(ModelsStore);
  private readonly accountsStore = inject(AccountsStore);
  protected readonly enginesStore = inject(EnginesStore);
  /** The engine the session runs with; chosen only with several. */
  protected readonly engine = signal<AgentEngineId>(DEFAULT_ENGINE);
  protected readonly defaultEngine = DEFAULT_ENGINE;
  private readonly provider = computed(() => ENGINE_PROVIDERS[this.engine()]);
  protected readonly providerLabel = computed(
    () => ACCOUNT_PROVIDER_LABELS[this.provider()],
  );
  /** "Claude", "Codex": the agent the prompt is for. */
  protected readonly agent = computed(() => agentName(this.engine()));
  /** The engine's accounts; the choice only shows with more than one. */
  protected readonly accounts = computed(() => {
    this.accountsStore.accounts();
    return this.accountsStore.ofProvider(this.provider());
  });
  /** The engine's provider has no account yet (once the list is known). */
  protected readonly noAccount = computed(
    () =>
      this.accountsStore.accounts() !== null && this.accounts().length === 0,
  );
  /**
   * The chosen environment's account for the engine, if it is one of the
   * engine's accounts: the server prefers it over the default when no
   * account is chosen.
   */
  private readonly environmentAccount = computed(() => {
    const environment = this.environments().find(
      (entry) => entry.id === this.environmentId(),
    );
    const id = environment?.presets?.[this.engine()]?.accountId;
    return id
      ? (this.accounts().find((entry) => entry.id === id) ?? null)
      : null;
  });
  /**
   * The choice without an account of its own: the environment's account
   * or the default one, and the one the server starts with instead while
   * it passes that one over, as `AccountsService.forNewSession` picks:
   * of the logged-in accounts, the preferred one first, then in order, the
   * first one below the switch threshold (while one is, those at it are
   * `blockedForNewSessions`), else the first one whose limit is not
   * exhausted. When all are exhausted the server takes the one that resets
   * first; the label keeps the preferred one then.
   */
  protected readonly automaticAccount = computed(() => {
    const environment = this.environmentAccount();
    const preferred =
      environment ?? this.accountsStore.defaultOf(this.provider());
    const kind = environment ? 'Environment' : 'Default';
    if (!preferred) {
      return { environment: false, label: kind };
    }
    const now = Date.now();
    const candidates = [
      preferred,
      ...this.accounts().filter((account) => account.id !== preferred.id),
    ].filter((account) => account.loggedIn !== false);
    const chosen =
      candidates.find(
        (account) =>
          !account.blockedForNewSessions && !limitExhausted(account, now),
      ) ??
      candidates.find((account) => !limitExhausted(account, now)) ??
      // A logged-out preset gives way to the default, as without one.
      (environment && preferred.loggedIn === false
        ? this.accountsStore.defaultOf(this.provider())
        : null) ??
      preferred;
    const reason =
      preferred.loggedIn === false
        ? 'logged out'
        : preferred.blockedForNewSessions
          ? 'near limit'
          : limitExhausted(preferred, now)
            ? 'limit reached'
            : null;
    const name =
      chosen.id !== preferred.id
        ? `${chosen.name}; ${preferred.name} ${reason ?? 'passed over'}`
        : preferred.loggedIn === false
          ? `${preferred.name}, logged out`
          : preferred.name;
    return { environment: environment !== null, label: `${kind} (${name})` };
  });
  private readonly environmentsApi = inject(EnvironmentsApi);

  /** The session was created. */
  readonly created = output<SessionDto>();
  /** Fills in the prompt and images, e.g. from content shared to the app. */
  readonly prefill = input<SessionPrefill | null>(null);
  private readonly promptField = viewChild(MarkdownEditor);
  protected readonly toolbar = inject(FormattingToolbarPreference);

  /** The engine's models; `''` stands for its default. */
  protected readonly modelOptions = computed(() =>
    this.modelsStore.models(this.engine()).map((option) => ({
      ...option,
      value: option.value ?? '',
    })),
  );
  /** The engine's permission modes. */
  protected readonly modeOptions = computed(() =>
    permissionModeOptions(
      this.enginesStore.capabilities(this.engine()).permissionModes,
    ),
  );
  protected readonly modeInfo = PERMISSION_MODE_INFO;
  protected readonly dangerousModes = DANGEROUS_PERMISSION_MODES;
  protected readonly repositories = signal<RepositoryDto[]>([]);
  protected readonly repositoriesLoaded = signal(false);
  protected readonly branches = signal(
    new Map<string, RepositoryBranchesResponse>(),
  );

  protected get prompt(): string {
    return this.promptText();
  }

  protected set prompt(value: string) {
    this.promptText.set(value);
  }
  /** Images for the first message. */
  protected readonly images = new AttachmentDrafts(inject(AttachmentsApi));
  protected model = '';
  /**
   * Chosen account; `''`: the default one (or, while its limit is
   * exhausted, the next one that is not; decided by the server).
   */
  protected accountId = '';
  /** See {@link initialPermissionMode}. */
  protected permissionMode: SessionPermissionMode =
    initialPermissionMode(DEFAULT_ENGINE);
  protected projectName = '';
  protected readonly environments = signal<EnvironmentDto[]>([]);
  /** Chosen environment; `''` for none. */
  protected readonly environmentId = signal('');
  /**
   * The user changed the workspace, model, mode or environment: the default
   * environment's presets no longer apply over it.
   */
  protected touched = false;
  /** The user picked the engine: an environment no longer changes it. */
  private enginePicked = false;
  protected readonly mode = signal<SessionMode>('repository');
  protected readonly choices = signal<RepositoryChoice[]>([emptyChoice()]);
  protected readonly creating = signal(false);
  /** Keys of the rows whose field registers a repository from GitHub. */
  private readonly registeringRows = signal<ReadonlySet<number>>(new Set());
  /** A row's repository is still being registered (its choice follows). */
  protected readonly registering = computed(() =>
    this.choices().some((choice) => this.registeringRows().has(choice.key)),
  );
  protected readonly createError = signal<string | null>(null);

  protected readonly chosenIds = computed(
    () => new Set(this.choices().map((choice) => choice.repositoryId)),
  );
  /**
   * GitHub repositories chosen for the session, the main one first: `#`
   * searches them; `#12` refers to the one that has it (or the first, see
   * DraftReferences).
   */
  protected readonly githubRepositories = computed(() =>
    this.mode() === 'scratch'
      ? []
      : this.choices()
          .map((choice) =>
            this.repositories().find(
              (repository) => repository.id === choice.repositoryId,
            ),
          )
          .filter((repository) => !!repository?.github)
          .map((repository) => repository?.fullName ?? ''),
  );
  /** The prompt (bound to the editor's text). */
  protected readonly promptText = signal('');
  protected readonly references = new ReferenceAutocomplete(
    () => this.githubRepositories(),
    (value) => this.setPrompt(value),
  );
  /** Comments and diffs chosen per reference. */
  protected readonly referenceOptions = signal<
    ReadonlyMap<string, ReferenceOptions>
  >(new Map());

  /** The references of the prompt, for the chips and starting. */
  protected readonly draftReferences = new DraftReferences(
    () => this.promptText(),
    () => this.githubRepositories(),
    () => this.referenceOptions(),
  );

  constructor() {
    // Not lost to a reload by the app (a new version).
    inject(UnsavedWork).register(
      () => this.promptText().trim() !== '' || this.images.images().length > 0,
      inject(DestroyRef),
    );
    // An environment chosen before the engines were known: its engine once
    // they are, unless the user changed the form meanwhile.
    effect(() => {
      if (!this.enginesStore.ready()) {
        return;
      }
      untracked(() => {
        if (this.touched) {
          return;
        }
        const environment = this.environments().find(
          (entry) => entry.id === this.environmentId(),
        );
        if (environment && environment.presetEngine !== this.engine()) {
          const before = this.engine();
          this.applyPresetEngine(environment);
          if (this.engine() !== before) {
            this.applyAgentPresets();
          }
        }
      });
    });
    effect(() => {
      const prefill = this.prefill();
      if (prefill) {
        // Only the prefill is tracked, not the images it adds.
        untracked(() => {
          this.setPrompt(prefill.prompt);
          if (prefill.files.length > 0) {
            this.images.add(prefill.files);
          }
          this.focusPrompt();
        });
      }
    });
  }

  /** Puts the cursor into the prompt (e.g. for the "New session" shortcut). */
  focusPrompt(): void {
    const field = this.promptField();
    field?.focus();
    field?.contentElement.scrollIntoView?.({ block: 'center' });
  }

  ngOnInit(): void {
    this.modelsStore.load();
    this.enginesStore.load();
    this.accountsStore.start();
    this.repositoriesApi.list().subscribe({
      next: ({ repositories }) => {
        this.repositories.set(repositories);
        this.repositoriesLoaded.set(true);
        this.dropUnknownRepositories();
      },
      error: () => this.repositoriesLoaded.set(true),
    });
    this.environmentsApi.list().subscribe({
      next: ({ environments }) => {
        this.environments.set(environments);
        const preset = environments.find((entry) => entry.isDefault);
        // Not over choices the user made while the list loaded.
        if (preset && !this.touched && !this.environmentId()) {
          this.chooseEnvironment(preset.id);
        }
      },
      error: () => undefined,
    });
  }

  /**
   * The account differs from the default one: chosen, or the environment's
   * (marked like the other fields off their app defaults).
   */
  protected accountChanged(): boolean {
    return this.accountId !== '' || this.environmentAccount() !== null;
  }

  /** The permission mode differs from the engine's initial one. */
  protected permissionModeChanged(): boolean {
    return this.permissionMode !== initialPermissionMode(this.engine());
  }

  /** The user picked an environment (see {@link chooseEnvironment}). */
  protected pickEnvironment(id: string): void {
    this.touched = true;
    this.chooseEnvironment(id);
  }

  /**
   * The user picked an engine: the account, model and permission mode
   * follow it (its default account, model and mode, or the environment's
   * presets for it).
   */
  protected pickEngine(engine: AgentEngineId): void {
    if (engine === this.engine()) {
      return;
    }
    this.touched = true;
    this.enginePicked = true;
    this.setEngine(engine);
    this.applyAgentPresets();
  }

  /** Switches the engine; account, model and mode start at its defaults. */
  private setEngine(engine: AgentEngineId): void {
    this.engine.set(engine);
    this.modelsStore.load(engine);
    this.accountId = '';
    this.model = '';
    this.permissionMode = initialPermissionMode(engine);
  }

  /**
   * Preselects the environment's engine if this server has it, else the
   * default one (so that an engine an earlier environment chose does not
   * stick); not over an engine the user picked.
   */
  private applyPresetEngine(environment: EnvironmentDto): void {
    if (this.enginePicked) {
      return;
    }
    const preset = environment.presetEngine;
    const engine =
      preset && this.enginesStore.engines().some((entry) => entry.id === preset)
        ? preset
        : DEFAULT_ENGINE;
    if (engine !== this.engine()) {
      this.setEngine(engine);
    }
  }

  /** The user picked a mode (see {@link setMode}). */
  protected pickMode(mode: SessionMode): void {
    this.touched = true;
    this.setMode(mode);
  }

  /**
   * Removes chosen repositories that are not registered (e.g. presets of
   * an environment whose repository was removed), once the list is known.
   */
  private dropUnknownRepositories(): void {
    const known = new Set(
      this.repositories().map((repository) => repository.id),
    );
    this.choices.update((choices) => {
      const kept = choices.filter(
        (choice) => !choice.repositoryId || known.has(choice.repositoryId),
      );
      if (kept.length === choices.length) {
        return choices;
      }
      return kept.length === 0 && this.mode() === 'repository'
        ? [emptyChoice()]
        : kept;
    });
  }

  /**
   * Chooses the session's environment and fills in its presets
   * (repositories, engine, and the model and permission mode for the
   * engine); all stay editable.
   */
  protected chooseEnvironment(id: string): void {
    this.environmentId.set(id);
    const environment = this.environments().find((entry) => entry.id === id);
    if (!environment) {
      return;
    }
    this.applyPresetEngine(environment);
    this.applyAgentPresets();
    const known = new Set(
      this.repositories().map((repository) => repository.id),
    );
    const presets = environment.repositories.filter(
      (repository) =>
        !this.repositoriesLoaded() || known.has(repository.repositoryId),
    );
    if (presets.length > 0) {
      this.mode.set('repository');
      this.choices.set(
        presets.map((repository) => ({
          repositoryId: repository.repositoryId,
          baseBranch: repository.baseBranch ?? '',
          key: ++nextChoiceKey,
        })),
      );
      for (const repository of presets) {
        this.loadBranches(repository.repositoryId);
      }
    }
  }

  /** The chosen environment's model and mode for the session's engine. */
  private applyAgentPresets(): void {
    const environment = this.environments().find(
      (entry) => entry.id === this.environmentId(),
    );
    // Older servers send no presets.
    const presets = environment?.presets?.[this.engine()];
    if (!presets) {
      return;
    }
    if (presets.model) {
      this.model = presets.model;
    }
    if (presets.accountId) {
      // The environment's account (see automaticAccount).
      this.accountId = '';
    }
    if (
      presets.permissionMode &&
      this.enginesStore
        .capabilities(this.engine())
        .permissionModes.includes(presets.permissionMode)
    ) {
      this.permissionMode = presets.permissionMode;
    }
  }

  protected setMode(mode: SessionMode): void {
    this.mode.set(mode);
    this.choices.update((choices) => {
      if (mode === 'scratch') {
        return [];
      }
      const chosen = choices.filter((choice) => choice.repositoryId);
      return mode === 'repository' && chosen.length === 0
        ? [emptyChoice()]
        : chosen;
    });
  }

  protected addRepository(): void {
    this.touched = true;
    this.choices.update((choices) => [...choices, emptyChoice()]);
  }

  protected removeRepository(index: number): void {
    this.touched = true;
    this.choices.update((choices) => choices.filter((_, i) => i !== index));
  }

  protected chooseRepository(index: number, repositoryId: string): void {
    this.touched = true;
    this.updateChoice(index, { repositoryId, baseBranch: '' });
    this.loadBranches(repositoryId);
  }

  private loadBranches(repositoryId: string): void {
    if (repositoryId && !this.branches().has(repositoryId)) {
      this.repositoriesApi.branches(repositoryId).subscribe({
        next: (branches) =>
          this.branches.update((map) =>
            new Map(map).set(repositoryId, branches),
          ),
        error: () => undefined,
      });
    }
  }

  /**
   * A repository chosen in the field of choice `index` (registered by the
   * field if it was only on GitHub): listed and chosen there.
   */
  protected pickRepository(index: number, repository: RepositoryDto): void {
    this.repositories.update((list) =>
      list.some((entry) => entry.id === repository.id)
        ? list
        : [...list, repository].sort((a, b) =>
            a.fullName.localeCompare(b.fullName),
          ),
    );
    // Chosen already, here or (while it was registered) in another row.
    if (this.chosenIds().has(repository.id)) {
      return;
    }
    this.chooseRepository(index, repository.id);
  }

  /** The field of row `key` started or finished registering. */
  protected setRegistering(key: number, busy: boolean): void {
    this.registeringRows.update((keys) => {
      const next = new Set(keys);
      if (busy) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }

  /** Every field has a repository: another one can be added. */
  protected canAddRepository(): boolean {
    return this.choices().every((choice) => choice.repositoryId !== '');
  }

  protected chooseBaseBranch(index: number, baseBranch: string): void {
    this.touched = true;
    this.updateChoice(index, { baseBranch });
  }

  /** Label of the default base branch of a chosen repository. */
  protected defaultLabel(repositoryId: string): string {
    const known = this.defaultBranch(repositoryId);
    return known ? `Default (${known})` : 'Default branch';
  }

  /** A base branch other than the repository's default one is chosen. */
  protected baseBranchChanged(choice: RepositoryChoice): boolean {
    return (
      choice.baseBranch !== '' &&
      choice.baseBranch !== this.defaultBranch(choice.repositoryId)
    );
  }

  private defaultBranch(repositoryId: string): string | null {
    return (
      this.branches().get(repositoryId)?.defaultBranch ??
      this.repositories().find((repository) => repository.id === repositoryId)
        ?.defaultBranch ??
      null
    );
  }

  protected branchOptions(repositoryId: string): string[] {
    return this.branches().get(repositoryId)?.branches ?? [];
  }

  protected canStart(): boolean {
    if (
      (!this.prompt.trim() && this.images.ids().length === 0) ||
      this.images.busy() ||
      this.creating() ||
      this.registering() ||
      this.noAccount() ||
      this.draftReferences.unresolved()
    ) {
      return false;
    }
    switch (this.mode()) {
      case 'scratch':
        return true;
      case 'project':
        return PROJECT_NAME_PATTERN.test(this.projectName.trim());
      default:
        return (this.choices()[0]?.repositoryId ?? '') !== '';
    }
  }

  protected create(): void {
    if (!this.canStart()) {
      return;
    }
    const repositories = this.choices()
      .filter((choice) => choice.repositoryId)
      .map((choice) => ({
        repositoryId: choice.repositoryId,
        ...(choice.baseBranch ? { baseBranch: choice.baseBranch } : {}),
      }));
    const references = this.draftReferences.requests(this.prompt.trim());
    const request: CreateSessionRequest = {
      prompt: this.prompt.trim(),
      ...(references.length > 0 ? { references } : {}),
      ...(this.images.ids().length > 0
        ? { attachmentIds: this.images.ids() }
        : {}),
      ...(this.model ? { model: this.model } : {}),
      // Always sent: the API's default (`default`) differs from the form's.
      permissionMode: this.permissionMode,
      ...(repositories.length > 0 ? { repositories } : {}),
      ...(this.mode() === 'project'
        ? { newProject: { name: this.projectName.trim() } }
        : {}),
      ...(this.mode() === 'scratch' ? { scratch: true } : {}),
      ...(this.environmentId() ? { environmentId: this.environmentId() } : {}),
      ...(this.accountId ? { accountId: this.accountId } : {}),
      // Named whenever there is a choice; a server with one engine gets
      // the requests it always got.
      ...(this.enginesStore.several() || this.engine() !== DEFAULT_ENGINE
        ? { engine: this.engine() }
        : {}),
    };
    this.creating.set(true);
    this.createError.set(null);
    this.sessionsApi.create(request).subscribe({
      next: (session) => {
        this.creating.set(false);
        this.setPrompt('');
        this.referenceOptions.set(new Map());
        this.images.clear();
        this.projectName = '';
        this.created.emit(session);
      },
      error: (error: unknown) => {
        this.creating.set(false);
        this.createError.set(
          errorMessage(error, 'The session could not be started.'),
        );
      },
    });
  }

  protected onPaste(event: ClipboardEvent): void {
    const files = attachedFiles(event.clipboardData?.items ?? null);
    if (files.length > 0) {
      event.preventDefault();
      this.images.add(files);
    }
  }

  protected onPick(event: Event): void {
    const field = event.target as HTMLInputElement;
    this.images.add(attachedFiles(field.files));
    field.value = '';
  }

  protected onPromptKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.create();
      return;
    }
    const field = this.promptField();
    if (field) {
      this.references.keydown(event, field);
    }
  }

  /** Typed, or the caret moved: the `#` reference may have changed. */
  protected onPromptChange(): void {
    const field = this.promptField();
    if (field) {
      this.references.update(field);
    }
  }

  protected setReferenceOptions(change: {
    key: string;
    options: ReferenceOptions;
  }): void {
    this.referenceOptions.update((options) =>
      new Map(options).set(change.key, change.options),
    );
  }

  /** The user chose which repository a `#12` means. */
  protected chooseReferenceRepository(choice: {
    number: number;
    repository: string;
  }): void {
    const field = this.promptField();
    const next = qualifyReference(
      this.prompt,
      choice.number,
      choice.repository,
      field?.selectionStart ?? this.prompt.length,
    );
    this.setPrompt(next.text);
    if (field) {
      // The tap blurred the prompt: give it the caret back.
      field.value = next.text;
      field.focus();
      field.setSelectionRange(next.caret, next.caret);
    }
  }

  private setPrompt(value: string): void {
    this.promptText.set(value);
  }

  private updateChoice(index: number, patch: Partial<RepositoryChoice>): void {
    this.choices.update((choices) =>
      choices.map((choice, i) =>
        i === index ? { ...choice, ...patch } : choice,
      ),
    );
  }
}
