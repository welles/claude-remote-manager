import { Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { AccountsService } from '../accounts/accounts.service';
import { LimitsService } from '../limits/limits.service';
import { RemoteControlError } from './remote-control-error';

/** The right of a claude.ai login to see and use Claude Code sessions. */
const SESSIONS_SCOPE = 'user:sessions:claude_code';
/** A token this close to its end counts as expired. */
const EXPIRY_MARGIN_MS = 60_000;
/** Claude Code is asked to renew an account's login at most this often. */
export const RENEW_INTERVAL_MS = 5 * 60_000;
/** Sooner when it could not run through, e.g. without network. */
export const RENEW_RETRY_MS = 60_000;

const LOG_IN_AGAIN = 'Log this account in again (Settings, Accounts).';

interface StoredLogin {
  token: string;
  expiresAt: number | null;
}

/**
 * The claude.ai access tokens of the app's Claude accounts, read from the
 * file Claude Code keeps them in, each time one is needed. They are never
 * stored, logged or sent anywhere but to Anthropic's API (see
 * `RemoteControlClient`). The app does not renew them itself: refresh
 * tokens rotate, so a second program using them could log the account out.
 * Instead it starts a short Claude Code process of the account (the one
 * that reads its limits), which renews its own login.
 */
@Injectable()
export class AccountTokens {
  private readonly renewals = new Map<string, { at: number; ran: boolean }>();
  private readonly renewing = new Map<string, Promise<boolean>>();

  constructor(
    private readonly accounts: AccountsService,
    private readonly limits: LimitsService,
  ) {}

  /**
   * A valid token of the account. `rejected`: a token Anthropic no longer
   * takes, although it looks valid.
   */
  async get(accountId: string, rejected?: string): Promise<string> {
    const usable = (login: StoredLogin) =>
      login.token !== rejected &&
      (login.expiresAt === null ||
        login.expiresAt - EXPIRY_MARGIN_MS > Date.now());
    const login = await this.read(accountId);
    if (usable(login)) {
      return login.token;
    }
    const ran = await this.renew(accountId);
    const renewed = await this.read(accountId);
    if (usable(renewed)) {
      return renewed.token;
    }
    if (!ran && rejected === undefined) {
      // Perhaps only the network (Anthropic has not refused it): worth
      // trying again.
      throw new RemoteControlError(
        'unreachable',
        'The login has expired and could not be renewed yet. If this stays, log this account in again (Settings, Accounts).',
      );
    }
    throw new RemoteControlError(
      'login',
      `The login has expired and could not be renewed. ${LOG_IN_AGAIN}`,
    );
  }

  /** Has Claude Code renew the login, or did just before; whether that ran through. */
  private renew(accountId: string): Promise<boolean> {
    const running = this.renewing.get(accountId);
    if (running) {
      return running;
    }
    const last = this.renewals.get(accountId);
    if (
      last &&
      Date.now() - last.at < (last.ran ? RENEW_INTERVAL_MS : RENEW_RETRY_MS)
    ) {
      return Promise.resolve(last.ran);
    }
    const renewal = this.limits
      .account(accountId)
      .readNow()
      .catch(() => false)
      .then((ran) => {
        this.renewals.set(accountId, { at: Date.now(), ran });
        this.renewing.delete(accountId);
        return ran;
      });
    this.renewing.set(accountId, renewal);
    return renewal;
  }

  private async read(accountId: string): Promise<StoredLogin> {
    const file = this.accounts.claudeCredentialsFile(accountId);
    let stored: Record<string, unknown> | undefined;
    try {
      stored = file
        ? (
            JSON.parse(await readFile(file, 'utf8')) as {
              claudeAiOauth?: Record<string, unknown>;
            }
          ).claudeAiOauth
        : undefined;
    } catch {
      // Not there or not readable: the error could quote the file.
    }
    const token = stored?.['accessToken'];
    if (typeof token !== 'string' || !token) {
      throw new RemoteControlError(
        'login',
        `No claude.ai login found. ${LOG_IN_AGAIN}`,
      );
    }
    const scopes = stored?.['scopes'];
    if (Array.isArray(scopes) && !scopes.includes(SESSIONS_SCOPE)) {
      throw new RemoteControlError(
        'login',
        `The login may not use Claude Code sessions. ${LOG_IN_AGAIN}`,
      );
    }
    const expiresAt = stored?.['expiresAt'];
    return {
      token,
      expiresAt: typeof expiresAt === 'number' ? expiresAt : null,
    };
  }
}
