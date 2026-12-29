import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import {
  MAX_REMOTE_MESSAGE_LENGTH,
  type RemoteControlAccountProblem,
  type RemoteControlSettings,
  type RemoteEventsPage,
  type RemoteSessionDto,
  type RemoteSessionsResponse,
  type SessionEvent,
} from '@claude-remote-manager/shared-types';
import { AccountsService } from '../accounts/accounts.service';
import { requireObject, requireUuid } from '../common/validation';
import { DATABASE, type AppDatabase } from '../db/database';
import { appSettings } from '../db/schema';
import { RemoteControlClient, type JsonObject } from './remote-control-client';
import { RemoteControlError } from './remote-control-error';
import {
  RemoteSession,
  translateRecords,
  type RemoteFrame,
} from './remote-session';
import {
  isConnected,
  isRemoteControl,
  isRemoteSessionId,
  remoteSessionDto,
} from './remote-session-row';

/** Key of the switch in `app_settings`. */
export const REMOTE_CONTROL_KEY = 'remote-control';

/** An account's sessions are read again when someone asks after this. */
export const LIST_CACHE_MS = 10_000;
/** The state of sessions someone looks at is read this often. */
const WATCH_INTERVAL_MS = 15_000;
/** A session nobody looks at any more is followed a little longer. */
const LINGER_MS = 30_000;
const MAX_CURSOR_LENGTH = 2000;

const TURNED_OFF = 'Remote Control is turned off in the settings.';

interface CachedList {
  /** When it was requested. */
  at: number;
  rows: Promise<JsonObject[]>;
}

/**
 * Sessions of the app's Claude accounts that run elsewhere under Remote
 * Control: lists them, shows the ones someone looks at and sends them
 * messages. Asks Anthropic only while someone looks, and stores nothing
 * but the switch.
 */
@Injectable()
export class RemoteControlService implements OnModuleDestroy {
  private readonly logger = new Logger(RemoteControlService.name);
  private readonly lists = new Map<string, CachedList>();
  /** Sessions being followed, by account and session. */
  private readonly sessions = new Map<string, Promise<RemoteSession>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: AppDatabase,
    private readonly accounts: AccountsService,
    private readonly client: RemoteControlClient,
  ) {}

  onModuleDestroy(): void {
    this.closeAll(null);
  }

  settings(): RemoteControlSettings {
    const row = this.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, REMOTE_CONTROL_KEY))
      .get();
    const value = (row?.value ?? {}) as Record<string, unknown>;
    return { enabled: value['enabled'] === true };
  }

  updateSettings(request: unknown, now = new Date()): RemoteControlSettings {
    const { enabled } = requireObject(request);
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }
    const value = { enabled };
    this.db
      .insert(appSettings)
      .values({ key: REMOTE_CONTROL_KEY, value, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value, updatedAt: now },
      })
      .run();
    if (!enabled) {
      this.closeAll(TURNED_OFF);
    }
    return value;
  }

  /** The connected sessions of all logged-in Claude accounts. */
  async list(): Promise<RemoteSessionsResponse> {
    if (!this.settings().enabled) {
      return { enabled: false, sessions: [], problems: [] };
    }
    const problems: RemoteControlAccountProblem[] = [];
    // By ID: two of the app's accounts may be the same claude.ai account.
    const sessions = new Map<string, RemoteSessionDto>();
    const accounts = this.accounts
      .list()
      .filter(
        (account) =>
          account.provider === 'claude' && account.loggedIn !== false,
      );
    const lists = await Promise.allSettled(
      accounts.map((account) => this.cachedList(account.id).rows),
    );
    lists.forEach((list, index) => {
      const account = accounts[index];
      if (list.status === 'rejected') {
        const error = asRemoteError(list.reason);
        problems.push({
          accountId: account.id,
          accountName: account.name,
          problem: error.problem,
          message: error.message,
        });
        return;
      }
      for (const row of list.value) {
        const dto = isConnected(row) ? remoteSessionDto(account.id, row) : null;
        if (dto && !sessions.has(dto.id)) {
          sessions.set(dto.id, dto);
        }
      }
    });
    return {
      enabled: true,
      sessions: [...sessions.values()].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      ),
      problems,
    };
  }

  /**
   * Sends `listener` the session's history and then its changes; resolves
   * with how to stop that.
   */
  async subscribe(
    accountId: string,
    sessionId: string,
    listener: (frame: RemoteFrame) => void,
  ): Promise<() => void> {
    this.requireUsable(accountId, sessionId);
    const key = `${accountId}/${sessionId}`;
    let session: RemoteSession;
    try {
      session = await this.follow(key, accountId, sessionId);
    } catch (error) {
      throw httpError(error);
    }
    // Turned off (which closed it) while the history was loading.
    if (session.ended) {
      throw new ConflictException(TURNED_OFF);
    }
    const stop = session.subscribe(listener);
    this.watch();
    return () => {
      stop();
      const timer = setTimeout(() => {
        if (!session.watched) {
          this.drop(key, session);
        }
      }, LINGER_MS);
      timer.unref?.();
    };
  }

  /** The events before a page's cursor. */
  async eventsBefore(
    accountId: string,
    sessionId: string,
    before: unknown,
  ): Promise<RemoteEventsPage> {
    this.requireUsable(accountId, sessionId);
    if (
      typeof before !== 'string' ||
      !before ||
      before.length > MAX_CURSOR_LENGTH
    ) {
      throw new BadRequestException('before must be a cursor');
    }
    try {
      await this.requireRow(accountId, sessionId);
      const page = await this.client.events(accountId, sessionId, before);
      return {
        events: withoutOpenRequests(
          translateRecords(
            page.records.sort((a, b) => a.sequence - b.sequence),
          ),
        ),
        before: page.next,
      };
    } catch (error) {
      throw httpError(error);
    }
  }

  async send(
    accountId: string,
    sessionId: string,
    request: unknown,
  ): Promise<void> {
    this.requireUsable(accountId, sessionId);
    const body = requireObject(request);
    const id = requireUuid(body, 'id');
    const text = body['text'];
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > MAX_REMOTE_MESSAGE_LENGTH
    ) {
      throw new BadRequestException(
        `text must be 1 to ${MAX_REMOTE_MESSAGE_LENGTH} characters`,
      );
    }
    try {
      // Only to Remote Control sessions, not to others of the account.
      await this.requireRow(accountId, sessionId);
      await this.client.send(accountId, sessionId, { id, text });
    } catch (error) {
      throw httpError(error);
    }
  }

  private requireUsable(accountId: string, sessionId: string): void {
    if (!this.settings().enabled) {
      throw new ConflictException(TURNED_OFF);
    }
    if (this.accounts.providerOf(accountId) !== 'claude') {
      throw new NotFoundException('Unknown Claude account');
    }
    if (!isRemoteSessionId(sessionId)) {
      throw new BadRequestException('Not the ID of a remote session');
    }
  }

  /** The account's Remote Control sessions, connected or not. */
  private cachedList(accountId: string, fresh = false): CachedList {
    const cached = this.lists.get(accountId);
    if (cached && !fresh && Date.now() - cached.at < LIST_CACHE_MS) {
      return cached;
    }
    const rows = this.client
      .sessions(accountId)
      .then((list) => list.filter(isRemoteControl));
    // Failures are kept as long: no request per question then either.
    rows.catch(() => undefined);
    const list = { at: Date.now(), rows };
    this.lists.set(accountId, list);
    return list;
  }

  private async requireRow(
    accountId: string,
    sessionId: string,
  ): Promise<JsonObject> {
    const find = (rows: JsonObject[]) =>
      rows.find((row) => row['id'] === sessionId);
    const row =
      find(await this.cachedList(accountId).rows) ??
      find(await this.cachedList(accountId, true).rows);
    // Turned off while the list was loading.
    if (!this.settings().enabled) {
      throw new ConflictException(TURNED_OFF);
    }
    if (!row) {
      throw new NotFoundException(
        'This session is not reachable over Remote Control any more',
      );
    }
    return row;
  }

  private follow(
    key: string,
    accountId: string,
    sessionId: string,
  ): Promise<RemoteSession> {
    const existing = this.sessions.get(key);
    if (existing) {
      return existing.then((session) => {
        if (!session.ended) {
          return session;
        }
        // Given up before: someone looks again, so try again.
        if (this.sessions.get(key) === existing) {
          this.sessions.delete(key);
        }
        return this.follow(key, accountId, sessionId);
      });
    }
    const started = (async () => {
      const session = new RemoteSession(
        this.client,
        accountId,
        sessionId,
        await this.requireRow(accountId, sessionId),
      );
      await session.start();
      return session;
    })();
    this.sessions.set(key, started);
    started.catch(() => {
      if (this.sessions.get(key) === started) {
        this.sessions.delete(key);
      }
    });
    return started;
  }

  private drop(key: string, session: RemoteSession): void {
    session.close();
    const current = this.sessions.get(key);
    void current?.then(
      (value) => {
        if (value === session && this.sessions.get(key) === current) {
          this.sessions.delete(key);
        }
      },
      () => undefined,
    );
  }

  private closeAll(message: string | null): void {
    for (const session of this.sessions.values()) {
      session.then(
        (value) => value.close(message),
        () => undefined,
      );
    }
    this.sessions.clear();
    this.lists.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Keeps the state of the sessions someone looks at current. */
  private watch(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => void this.refresh(), WATCH_INTERVAL_MS);
    this.timer.unref?.();
  }

  private async refresh(): Promise<void> {
    if (this.sessions.size === 0) {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      return;
    }
    for (const [key, started] of [...this.sessions]) {
      const [accountId, sessionId] = key.split('/');
      try {
        const session = await started;
        if (!this.sessions.has(key) || session.ended) {
          continue; // turned off or left meanwhile, or given up
        }
        const list = this.cachedList(accountId);
        const row = (await list.rows).find(
          (candidate) => candidate['id'] === sessionId,
        );
        if (session.ended) {
          continue;
        }
        if (row) {
          session.update(row, list.at);
        } else {
          session.gone(list.at);
        }
      } catch (error) {
        this.logger.debug(
          `Could not read the state of a remote session: ${asRemoteError(error).message}`,
        );
      }
    }
  }
}

/**
 * Requests an older page leaves open were answered in a newer one, or the
 * session's state says that they wait: shown as open they would stay so.
 */
function withoutOpenRequests(events: SessionEvent[]): SessionEvent[] {
  const resolved = new Set(
    events.flatMap((event) =>
      event.type === 'permission.resolved' ? [event.requestId] : [],
    ),
  );
  return events.filter(
    (event) =>
      event.type !== 'permission.request' || resolved.has(event.requestId),
  );
}

function asRemoteError(error: unknown): RemoteControlError {
  return error instanceof RemoteControlError
    ? error
    : new RemoteControlError('unsupported', 'The sessions could not be read.');
}

/** For the API's clients: a problem at Anthropic is a bad gateway. */
function httpError(error: unknown): unknown {
  if (!(error instanceof RemoteControlError)) {
    return error;
  }
  return error.status === 404
    ? new NotFoundException(
        'This session is not reachable over Remote Control any more',
      )
    : new BadGatewayException(error.message);
}
