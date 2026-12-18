import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { Subject } from 'rxjs';
import {
  ACCOUNT_PROVIDER_LABELS,
  ACCOUNT_PROVIDERS,
  MAIN_ACCOUNT_ID,
  type AccountProvider,
  MAX_ACCOUNT_NAME_LENGTH,
  DEFAULT_ACCOUNT_SWITCH_THRESHOLD,
  MAX_ACCOUNT_SWITCH_THRESHOLD,
  MIN_ACCOUNT_SWITCH_THRESHOLD,
  type AccountSwitchingSettings,
  type AccountDto,
  type AccountLoginDto,
  type CreateAccountRequest,
  type ReorderAccountsRequest,
  type UpdateAccountRequest,
} from '@claude-remote-manager/shared-types';
import { DATABASE, type AppDatabase } from '../db/database';
import { accounts, appSettings, sessions } from '../db/schema';
import {
  optionalEnum,
  requireObject,
  requireString,
} from '../common/validation';
import type { AgentAccount } from '../agent/agent-runner';
import { LimitsService } from '../limits/limits.service';
import { ClaudeAccountDirectories } from './claude-account-directories';
import type { ClaudeCli } from './claude-cli';
import type {
  AccountBackend,
  AccountLogin,
  AccountStatus,
} from './account-backend';

/** Nest tokens of the helpers (replaced in tests). */
export const CLAUDE_CLI = Symbol('CLAUDE_CLI');
export const CLAUDE_ACCOUNT_DIRECTORIES = Symbol('CLAUDE_ACCOUNT_DIRECTORIES');
/** The ChatGPT accounts' backend (Codex homes); absent without Codex. */
export const CHATGPT_ACCOUNTS = Symbol('CHATGPT_ACCOUNTS');

/** Key of the automatic switch's settings in `app_settings`. */
export const ACCOUNT_SWITCHING_KEY = 'accounts';

type AccountRow = typeof accounts.$inferSelect;

/**
 * How old the login states may get: read again when someone lists the
 * accounts after this, and in the background every
 * {@link LOGIN_REFRESH_INTERVAL_MS} (logins from a terminal, expired ones).
 */
export const LOGIN_STALE_MS = 5 * 60_000;
export const LOGIN_REFRESH_INTERVAL_MS = 15 * 60_000;

/** How long a finished login stays visible in the UI. */
const LOGIN_RESULT_MS = 10 * 60_000;
const MAX_CODE_LENGTH = 2000;

interface LoginState extends AccountLoginDto {
  process: AccountLogin | null;
  /** Clears a finished login from the list. */
  timer: NodeJS.Timeout | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Claude accounts (see `AccountDto`): managing them, logging them in
 * and out from the UI, and which one a session process runs with.
 */
@Injectable()
export class AccountsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountsService.name);
  private readonly logins = new Map<string, LoginState>();
  private readonly changes = new Subject<AccountDto[]>();
  private destroyed = false;
  private refreshedAt = 0;
  private refreshing: Promise<void> | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  /** See scheduleResetPublish. */
  private resetPublishTimer: NodeJS.Timeout | null = null;
  /** Whether a running process uses an account; set by the sessions. */
  private inUse: (accountId: string) => boolean = () => false;
  /** Accounts being removed: no process starts with them any more. */
  /** Short-lived processes (reviews, probes) per account that run now. */
  private readonly leases = new Map<string, number>();
  private readonly removing = new Set<string>();

  /** Emits all accounts after every change (logins, limits, edits). */
  readonly changes$ = this.changes.asObservable();

  constructor(
    @Inject(DATABASE) private readonly db: AppDatabase,
    @Inject(CLAUDE_CLI) private readonly cli: ClaudeCli,
    @Inject(CLAUDE_ACCOUNT_DIRECTORIES)
    private readonly directories: ClaudeAccountDirectories,
    private readonly limits: LimitsService,
    @Optional()
    @Inject(CHATGPT_ACCOUNTS)
    private readonly chatgpt?: AccountBackend | null,
  ) {
    limits.setAccounts(
      () => this.rows().map((row) => row.id),
      // Logged-out accounts have no limits to read.
      () =>
        this.rows()
          // Unknown (`null`) counts: a failed check must not stop them.
          .filter((row) => row.loggedIn !== false)
          .map((row) => row.id),
    );
    limits.changes$.subscribe(() => this.publish());
  }

  /** Reads the login state of every account in the background. */
  onModuleInit(): void {
    void this.refreshAll();
    this.refreshTimer = setInterval(
      () => void this.refreshAll(),
      LOGIN_REFRESH_INTERVAL_MS,
    );
    this.refreshTimer.unref?.();
  }

  /** Reads the login states again in the background if they are old. */
  refreshIfStale(now = Date.now()): void {
    if (now - this.refreshedAt >= LOGIN_STALE_MS) {
      void this.refreshAll();
    }
  }

  /** Stops logins in progress; later results are dropped. */
  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.resetPublishTimer) {
      clearTimeout(this.resetPublishTimer);
    }
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
    for (const id of [...this.logins.keys()]) {
      this.cancelLogin(id);
    }
  }

  /** Tells the accounts which ones running session processes use. */
  setUsage(inUse: (accountId: string) => boolean): void {
    this.inUse = inUse;
  }

  list(): AccountDto[] {
    return this.rows().map((row) => this.toDto(row));
  }

  get(id: string): AccountDto {
    return this.toDto(this.requireRow(id));
  }

  /** Whether an account exists and is not being removed. */
  isUsable(id: string): boolean {
    return !this.removing.has(id) && this.exists(id);
  }

  /** The provider of an account; `null` if it is not there. */
  providerOf(id: string): AccountProvider | null {
    return this.row(id)?.provider ?? null;
  }

  /** Whether an account exists. */
  exists(id: string): boolean {
    return this.row(id) !== undefined;
  }

  /**
   * Adds an account and starts its login (the UI shows the URL and asks
   * for the code).
   */
  async create(request: CreateAccountRequest): Promise<AccountDto> {
    const body = requireObject(request);
    const provider =
      optionalEnum(body, 'provider', ACCOUNT_PROVIDERS) ?? 'claude';
    const name = this.validName(body);
    const id = randomUUID();
    await this.backend(provider).prepare(id);
    const position =
      this.rows().reduce((max, row) => Math.max(max, row.position), -1) + 1;
    this.db
      .insert(accounts)
      .values({ id, provider, name, position, directory: id })
      .run();
    this.startLogin(id);
    this.publish();
    return this.get(id);
  }

  update(id: string, request: UpdateAccountRequest): AccountDto {
    const body = requireObject(request);
    const row = this.requireUsable(id);
    // Both checked before anything is written.
    const name = 'name' in body ? this.validName(body) : undefined;
    if ('isDefault' in body && body['isDefault'] !== true) {
      throw new BadRequestException('isDefault can only be set to true');
    }
    if (name !== undefined) {
      this.db.update(accounts).set({ name }).where(eq(accounts.id, id)).run();
    }
    if ('isDefault' in body) {
      this.db.transaction((tx) => {
        // One default per provider.
        tx.update(accounts)
          .set({ isDefault: false })
          .where(eq(accounts.provider, row.provider))
          .run();
        tx.update(accounts)
          .set({ isDefault: true })
          .where(eq(accounts.id, id))
          .run();
      });
    }
    this.publish();
    return this.get(id);
  }

  /** Sets the order (the order of the automatic switch). */
  reorder(request: ReorderAccountsRequest): AccountDto[] {
    const body = requireObject(request);
    const ids = body['ids'];
    const current = this.rows().map((row) => row.id);
    if (
      !Array.isArray(ids) ||
      ids.length !== current.length ||
      new Set(ids).size !== ids.length ||
      !ids.every((id) => typeof id === 'string' && current.includes(id))
    ) {
      throw new BadRequestException('ids must list every account once');
    }
    this.db.transaction((tx) => {
      ids.forEach((id: string, position) => {
        tx.update(accounts).set({ position }).where(eq(accounts.id, id)).run();
      });
    });
    this.publish();
    return this.list();
  }

  /** The settings of the automatic switch (see `AccountSwitchingSettings`). */
  switching(): AccountSwitchingSettings {
    const row = this.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, ACCOUNT_SWITCHING_KEY))
      .get();
    const stored = (row?.value ?? {}) as Record<string, unknown>;
    const threshold = stored['threshold'];
    return {
      threshold:
        typeof threshold === 'number' &&
        Number.isInteger(threshold) &&
        threshold >= MIN_ACCOUNT_SWITCH_THRESHOLD &&
        threshold <= MAX_ACCOUNT_SWITCH_THRESHOLD
          ? threshold
          : DEFAULT_ACCOUNT_SWITCH_THRESHOLD,
    };
  }

  updateSwitching(
    request: Partial<AccountSwitchingSettings>,
    now = new Date(),
  ): AccountSwitchingSettings {
    const body = requireObject(request);
    const next = this.switching();
    const threshold = body['threshold'];
    if (threshold !== undefined) {
      if (
        typeof threshold !== 'number' ||
        !Number.isInteger(threshold) ||
        threshold < MIN_ACCOUNT_SWITCH_THRESHOLD ||
        threshold > MAX_ACCOUNT_SWITCH_THRESHOLD
      ) {
        throw new BadRequestException(
          `threshold must be an integer from ${MIN_ACCOUNT_SWITCH_THRESHOLD} to ${MAX_ACCOUNT_SWITCH_THRESHOLD}`,
        );
      }
      next.threshold = threshold;
    }
    this.db
      .insert(appSettings)
      .values({ key: ACCOUNT_SWITCHING_KEY, value: next, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: next, updatedAt: now },
      })
      .run();
    // Which accounts new sessions may use follows the threshold.
    this.publish();
    return next;
  }

  /**
   * Logs an account out and removes it with its directory. Its sessions
   * continue with the default account. The main account can only be
   * logged out.
   */
  async remove(id: string): Promise<void> {
    const row = this.requireRow(id);
    if (row.directory === null) {
      throw new ConflictException(
        'The main account cannot be removed; log it out instead',
      );
    }
    const busy = () =>
      new ConflictException(
        'A running session uses this account; switch it to another account or end it first',
      );
    if (this.used(id) || this.removing.has(id)) {
      throw busy();
    }
    // From now on no process starts with it (sessions take the default).
    this.removing.add(id);
    let loggedOut = false;
    let removed = false;
    // Without its engine on this server (a ChatGPT account without Codex)
    // only the row goes: its directory stays where it is.
    const available = row.provider !== 'chatgpt' || !!this.chatgpt;
    try {
      this.cancelLogin(id);
      try {
        if (!available) {
          throw new Error('Codex is not available on this server');
        }
        await this.backend(row.provider).logout(this.agentAccountOf(row));
        loggedOut = true;
      } catch (error) {
        this.logger.warn(
          `Could not log out account ${id} before removing it: ${errorMessage(error)}`,
        );
      }
      if (this.used(id)) {
        // Started before the removal began.
        throw busy();
      }
      // The directory first: if that fails, the account stays (retry).
      if (available) {
        await this.backend(row.provider).remove(row.directory);
      } else {
        this.logger.warn(
          `Removed account ${id} without its directory ${row.directory ?? ''}: Codex is not available on this server`,
        );
      }
      // A login started meanwhile goes too.
      this.cancelLogin(id);
      this.deleteRow(row);
      this.limits.forget(id);
      removed = true;
    } finally {
      this.removing.delete(id);
      if (loggedOut && !removed) {
        // Logged out although it stays: show that.
        await this.refresh(id);
      }
      this.publish();
    }
  }

  private deleteRow(row: AccountRow): void {
    const id = row.id;
    this.db.transaction((tx) => {
      tx.update(sessions)
        .set({ accountId: null })
        .where(eq(sessions.accountId, id))
        .run();
      tx.delete(accounts).where(eq(accounts.id, id)).run();
      // Whatever is marked now (not the row read before the awaits), per
      // provider.
      const hasDefault = tx
        .select()
        .from(accounts)
        .where(
          and(
            eq(accounts.isDefault, true),
            eq(accounts.provider, row.provider),
          ),
        )
        .get();
      if (!hasDefault) {
        const first = tx
          .select()
          .from(accounts)
          .where(eq(accounts.provider, row.provider))
          .orderBy(asc(accounts.position))
          .get();
        if (first) {
          tx.update(accounts)
            .set({ isDefault: true })
            .where(eq(accounts.id, first.id))
            .run();
        }
      }
    });
  }

  /** Starts (or restarts) the login of an account from the UI. */
  startLogin(id: string): AccountDto {
    const row = this.requireUsable(id);
    this.cancelLogin(id);
    const process = this.backend(row.provider).login(this.agentAccountOf(row));
    const state: LoginState = {
      status: 'starting',
      url: null,
      userCode: null,
      error: null,
      process,
      timer: null,
    };
    this.logins.set(id, state);
    Promise.all([process.url, process.userCode ?? Promise.resolve(null)]).then(
      ([url, userCode]) => {
        if (this.logins.get(id) === state && state.status === 'starting') {
          state.status = 'waiting';
          state.url = url;
          state.userCode = userCode;
          this.publish();
        }
      },
      () => undefined,
    );
    void process.done.then(async (error) => {
      if (this.logins.get(id) !== state) {
        return;
      }
      state.process = null;
      if (error === null) {
        const read = await this.refresh(id);
        if (this.logins.get(id) !== state) {
          return;
        }
        // Claude Code said it worked; only a status that says otherwise
        // counts against it (an unreadable one is checked again later).
        const loggedIn = !read || this.row(id)?.loggedIn === true;
        state.status = loggedIn ? 'done' : 'failed';
        if (loggedIn) {
          // Perhaps another subscription now: its limits are read afresh.
          this.limits.forget(id);
        }
        state.error = loggedIn ? null : 'Claude Code is not logged in';
      } else {
        state.status = 'failed';
        state.error = error;
      }
      state.timer = setTimeout(() => {
        if (this.logins.get(id) === state) {
          this.logins.delete(id);
          this.publish();
        }
      }, LOGIN_RESULT_MS);
      state.timer.unref?.();
      this.publish();
    });
    this.publish();
    return this.get(id);
  }

  /** Sends the code from the browser to the running login. */
  submitLoginCode(id: string, body: unknown): AccountDto {
    this.requireUsable(id);
    const code = requireString(requireObject(body), 'code', {
      maxLength: MAX_CODE_LENGTH,
      notBlank: true,
    });
    const state = this.logins.get(id);
    if (!state?.process?.submit || state.status !== 'waiting') {
      throw new ConflictException('No login waits for a code; start it again');
    }
    state.status = 'verifying';
    state.process.submit(code);
    this.publish();
    return this.get(id);
  }

  cancelLogin(id: string): void {
    const state = this.logins.get(id);
    if (!state) {
      return;
    }
    this.logins.delete(id);
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.process?.cancel();
    this.publish();
  }

  async logout(id: string): Promise<AccountDto> {
    const row = this.requireUsable(id);
    this.cancelLogin(id);
    try {
      await this.backend(row.provider).logout(this.agentAccountOf(row));
    } catch (error) {
      throw new ConflictException(`Logout failed: ${errorMessage(error)}`);
    }
    // The limits belonged to the login that is gone.
    this.limits.forget(id);
    await this.refresh(id);
    return this.get(id);
  }

  /**
   * Reads the login state of an account again. Resolves with whether it
   * could be read (and was stored).
   */
  async refresh(id: string): Promise<boolean> {
    const row =
      this.destroyed || this.removing.has(id) ? undefined : this.row(id);
    if (!row) {
      return false;
    }
    let status: AccountStatus;
    try {
      status = await this.backend(row.provider).status(
        this.agentAccountOf(row),
      );
    } catch (error) {
      this.logger.warn(
        `Could not read the login of account ${id}: ${errorMessage(error)}`,
      );
      return false;
    }
    if (this.destroyed) {
      return false;
    }
    this.db
      .update(accounts)
      .set({
        loggedIn: status.loggedIn,
        email: status.email,
        organization: status.organization,
        subscriptionType: status.subscriptionType,
        loginExpiresAt: status.loginExpiresAt,
      })
      .where(eq(accounts.id, id))
      .run();
    this.publish();
    return true;
  }

  /** Reads every account's login state; shares a read in flight. */
  refreshAll(): Promise<void> {
    this.refreshedAt = Date.now();
    this.refreshing ??= (async () => {
      try {
        for (const row of this.destroyed ? [] : this.rows()) {
          await this.refresh(row.id);
        }
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /**
   * The account a process of a session runs with (`null`: the default
   * account; one that is gone: the default too), with its directory made
   * ready (shared entries, MCP servers).
   */
  async agentAccount(
    accountId: string | null,
    provider: AccountProvider = 'claude',
  ): Promise<AgentAccount & { id: string }> {
    const row = this.pick(accountId, provider);
    if (row.directory !== null) {
      await this.backend(row.provider).prepare(row.directory);
    }
    return { id: row.id, ...this.agentAccountOf(row) };
  }

  /**
   * Runs a short-lived process (review, probe) with an account (see
   * {@link agentAccount}; `exact`: that account or a failure); the account
   * counts as in use meanwhile, so it cannot be removed under it.
   */
  async withAccount<T>(
    accountId: string | null,
    task: (account: AgentAccount & { id: string }) => Promise<T>,
    {
      exact = false,
      provider = 'claude',
    }: { exact?: boolean; provider?: AccountProvider } = {},
  ): Promise<T> {
    // Chosen and counted at once, before the directory is prepared, so a
    // removal cannot slip in between.
    const row = exact
      ? this.pickExact(accountId ?? '')
      : this.pick(accountId, provider);
    this.leases.set(row.id, (this.leases.get(row.id) ?? 0) + 1);
    try {
      if (row.directory !== null) {
        await this.backend(row.provider).prepare(row.directory);
      }
      return await task({ id: row.id, ...this.agentAccountOf(row) });
    } finally {
      const left = (this.leases.get(row.id) ?? 1) - 1;
      if (left > 0) {
        this.leases.set(row.id, left);
      } else {
        this.leases.delete(row.id);
      }
    }
  }

  /**
   * The ID of the account a process started now uses (see
   * {@link agentAccount}), without preparing anything.
   */
  pickId(
    accountId: string | null,
    provider: AccountProvider = 'claude',
  ): string {
    return this.pick(accountId, provider).id;
  }

  /**
   * The account itself, else (unknown, of another provider or being
   * removed) the provider's default.
   */
  private pick(
    accountId: string | null,
    provider: AccountProvider,
  ): AccountRow {
    const own =
      accountId && !this.removing.has(accountId)
        ? this.row(accountId)
        : undefined;
    return own && own.provider === provider ? own : this.defaultRow(provider);
  }

  private pickExact(accountId: string): AccountRow {
    if (this.removing.has(accountId)) {
      throw new ConflictException(`Account ${accountId} is being removed`);
    }
    return this.requireRow(accountId);
  }

  private used(id: string): boolean {
    return this.inUse(id) || (this.leases.get(id) ?? 0) > 0;
  }

  /**
   * Claude Code's state file (`.claude.json`) of a Claude account, `null`
   * for an unknown account or one of another provider. Only for reading.
   */
  claudeStateFile(accountId: string): string | null {
    const row = this.row(accountId);
    return row && row.provider === 'claude'
      ? this.directories.stateFile(row.directory)
      : null;
  }

  /** The account a session effectively uses (`null`: the default). */
  effectiveId(
    accountId: string | null,
    provider: AccountProvider = 'claude',
  ): string | null {
    // As processes pick it: one being removed counts as the default.
    try {
      return this.pick(accountId, provider).id;
    } catch (error) {
      if (error instanceof ConflictException) {
        // The provider has no account (left): starting says so.
        return null;
      }
      throw error;
    }
  }

  /**
   * The account of a new session: the requested one, else the preferred
   * one (an environment's preset, if it is still an account of the
   * provider) or the default, unless its limit is at the switch threshold
   * (see `AccountSwitchingSettings`), then the first one in order below it;
   * when none is, the first one whose limit is not exhausted; when all
   * are, the one that resets first, else the preferred one or the default.
   * A requested account at the threshold is refused (409) while another
   * account of the provider is below it.
   */
  forNewSession(
    requested: string | undefined,
    provider: AccountProvider = 'claude',
    preferredId: string | null = null,
    now = Date.now(),
  ): string {
    const { threshold } = this.switching();
    if (requested !== undefined) {
      const row = this.row(requested);
      if (row?.provider !== provider) {
        throw new BadRequestException(
          "accountId is not a known account of the session's engine",
        );
      }
      if (this.blockedForNewSessions(row, threshold, now)) {
        throw new ConflictException(
          `The account "${row.name}" has used ${threshold} % or more of a usage limit; start the session with another account`,
        );
      }
      return requested;
    }
    const preferred = this.pick(preferredId, provider);
    const candidates = [
      preferred,
      ...this.rows().filter(
        (row) => row.id !== preferred.id && row.provider === provider,
      ),
    ].filter((row) => row.loggedIn !== false);
    // When all are exhausted: the preferred one to wait for, unless it is a
    // logged-out preset (then the default, as without a preset).
    const fallback =
      preferredId !== null && preferred.loggedIn === false
        ? this.defaultRow(provider)
        : preferred;
    return (
      candidates.find(
        (row) => !this.limits.account(row.id).atThreshold(threshold, [], now),
      )?.id ??
      candidates.find(
        (row) => this.limits.account(row.id).exhaustedUntil([], now) === null,
      )?.id ??
      this.earliestReset([], now, provider)?.id ??
      fallback.id
    );
  }

  /**
   * Whether a new session may not start with the account: it is at the
   * switch threshold and another account of its provider (logged in, not
   * being removed) is below it. When all are at it, none is blocked.
   */
  private blockedForNewSessions(
    row: AccountRow,
    threshold = this.switching().threshold,
    now = Date.now(),
  ): boolean {
    return (
      this.limits.account(row.id).atThreshold(threshold, [], now) &&
      this.switchable(row.provider).some(
        (other) =>
          other.id !== row.id &&
          !this.limits.account(other.id).atThreshold(threshold, [], now),
      )
    );
  }

  /**
   * The account to switch to from `current`: the next one in order after
   * it (wrapping around) that is logged in, not in `exclude` and whose
   * limits (the 5-hour and weekly windows and `windows`, e.g. the
   * per-model one that was rejected) are below the switch threshold (see
   * `AccountSwitchingSettings`); when there is none (and not
   * `belowThreshold`), the next one whose limits are not known to be
   * exhausted. `null` if there is none.
   */
  nextAvailable(
    current: string,
    {
      windows = [],
      exclude = [],
      belowThreshold = false,
      now = Date.now(),
    }: {
      windows?: string[];
      exclude?: string[];
      belowThreshold?: boolean;
      now?: number;
    } = {},
  ): string | null {
    const provider = this.row(current)?.provider ?? 'claude';
    const rows = this.switchable(provider);
    const index = rows.findIndex((row) => row.id === current);
    const ordered = (
      index < 0 ? rows : [...rows.slice(index + 1), ...rows.slice(0, index)]
    ).filter((row) => row.id !== current && !exclude.includes(row.id));
    const { threshold } = this.switching();
    const below = ordered.find(
      (row) =>
        !this.limits.account(row.id).atThreshold(threshold, windows, now, {
          anyExhausted: true,
        }),
    );
    if (below || belowThreshold) {
      return below?.id ?? null;
    }
    return (
      ordered.find(
        (row) =>
          this.limits.account(row.id).exhaustedUntil(windows, now) === null,
      )?.id ?? null
    );
  }

  /**
   * When every account is exhausted: the one whose limits reset first,
   * with that time; `null` when no reset is known.
   */
  earliestReset(
    windows: string[] = [],
    now = Date.now(),
    provider: AccountProvider = 'claude',
  ): { id: string; at: Date } | null {
    let best: { id: string; at: Date } | null = null;
    for (const row of this.switchable(provider)) {
      const at = this.limits.account(row.id).exhaustedUntil(windows, now);
      if (at && (!best || at < best.at)) {
        best = { id: row.id, at };
      }
    }
    return best;
  }

  /** Whether a session can (still) use the account: see switchable. */
  isSwitchable(id: string): boolean {
    const provider = this.row(id)?.provider;
    return !!provider && this.switchable(provider).some((row) => row.id === id);
  }

  /** Accounts a session can switch to: logged in (or unknown), not removed. */
  private switchable(provider: AccountProvider): AccountRow[] {
    return this.rows().filter(
      (row) =>
        row.provider === provider &&
        row.loggedIn !== false &&
        !this.removing.has(row.id),
    );
  }

  /** How a provider's accounts live here; 409 for one without engine. */
  private backend(provider: AccountProvider): AccountBackend {
    if (provider === 'claude') {
      return {
        path: (directory) => this.directories.path(directory),
        prepare: (directory) => this.directories.prepare(directory),
        remove: (directory) => this.directories.remove(directory),
        status: (account) => this.cli.status(account),
        logout: (account) => this.cli.logout(account),
        login: (account) => this.cli.login(account),
      };
    }
    if (!this.chatgpt) {
      throw new ConflictException(
        'ChatGPT accounts need Codex, which this server does not have',
      );
    }
    return this.chatgpt;
  }

  private agentAccountOf(row: AccountRow): AgentAccount {
    return {
      configDir: this.backend(row.provider).path(row.directory),
      main: row.directory === null,
    };
  }

  private validName(body: Record<string, unknown>): string {
    const name = requireString(body, 'name', {
      maxLength: MAX_ACCOUNT_NAME_LENGTH,
      notBlank: true,
    }).trim();
    return name;
  }

  private rows(): AccountRow[] {
    return this.db
      .select()
      .from(accounts)
      .orderBy(asc(accounts.position), asc(accounts.createdAt))
      .all();
  }

  private row(id: string): AccountRow | undefined {
    return this.db.select().from(accounts).where(eq(accounts.id, id)).get();
  }

  /** An account that is not being removed (else 409). */
  private requireUsable(id: string): AccountRow {
    const row = this.requireRow(id);
    if (this.removing.has(id)) {
      throw new ConflictException(`Account ${id} is being removed`);
    }
    return row;
  }

  private requireRow(id: string): AccountRow {
    const row = this.row(id);
    if (!row) {
      throw new NotFoundException(`Account ${id} not found`);
    }
    return row;
  }

  /**
   * The provider's default account; for Claude the main one if none is
   * marked. 409 when the provider has no account.
   */
  private defaultRow(provider: AccountProvider): AccountRow {
    // Not one being removed (the main account never is).
    const rows = this.rows().filter(
      (row) => row.provider === provider && !this.removing.has(row.id),
    );
    const found =
      rows.find((row) => row.isDefault) ??
      rows.find((row) => row.id === MAIN_ACCOUNT_ID) ??
      rows[0];
    if (!found) {
      throw new ConflictException(
        `There is no ${ACCOUNT_PROVIDER_LABELS[provider]} account: add one under Settings → Accounts`,
      );
    }
    return found;
  }

  private toDto(row: AccountRow): AccountDto {
    const login = this.logins.get(row.id);
    return {
      id: row.id,
      provider: row.provider,
      name: row.name,
      position: row.position,
      isDefault: row.isDefault,
      main: row.directory === null,
      loggedIn: row.loggedIn,
      email: row.email,
      organization: row.organization,
      subscriptionType: row.subscriptionType,
      loginExpiresAt: row.loginExpiresAt,
      limits: this.limits.get(row.id),
      blockedForNewSessions: this.blockedForNewSessions(row),
      login: login
        ? {
            status: login.status,
            url: login.url,
            userCode: login.userCode,
            error: login.error,
          }
        : null,
    };
  }

  private publish(): void {
    if (this.destroyed) {
      return;
    }
    const list = this.list();
    this.changes.next(list);
    this.scheduleResetPublish(list);
  }

  /**
   * `blockedForNewSessions` depends on the time: a window that resets
   * frees its account without anything else changing. Publishes again
   * just after the next reset of a window of an account at the threshold
   * (it may free that account, or block another one once the first is
   * below the threshold again).
   */
  private scheduleResetPublish(list: AccountDto[], now = Date.now()): void {
    if (this.resetPublishTimer) {
      clearTimeout(this.resetPublishTimer);
      this.resetPublishTimer = null;
    }
    const { threshold } = this.switching();
    let next: number | null = null;
    for (const account of list) {
      if (!this.limits.account(account.id).atThreshold(threshold, [], now)) {
        continue;
      }
      for (const window of account.limits.windows) {
        const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
        if (reset > now && (next === null || reset < next)) {
          next = reset;
        }
      }
    }
    if (next === null) {
      return;
    }
    // Long waits in steps of at most a day (the timer's limit is ~24 days).
    const delay = Math.min(next - now + 1000, 86_400_000);
    this.resetPublishTimer = setTimeout(() => {
      this.resetPublishTimer = null;
      this.publish();
    }, delay);
    this.resetPublishTimer.unref?.();
  }
}

/**
 * What a cache of a provider's default account (its models, its commands)
 * depends on: the account and its login. Changes when another account
 * becomes the default or the default's login changes.
 */
export function defaultAccountKey(
  accounts: AccountDto[],
  provider: AccountProvider = 'claude',
): string {
  const own = accounts.filter((account) => account.provider === provider);
  const chosen =
    own.find((account) => account.isDefault) ??
    own.find((account) => account.main) ??
    own[0];
  return chosen
    ? [chosen.id, chosen.loggedIn, chosen.email, chosen.subscriptionType].join(
        '|',
      )
    : '';
}
