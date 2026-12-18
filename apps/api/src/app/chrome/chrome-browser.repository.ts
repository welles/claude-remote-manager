import { Inject, Injectable } from '@nestjs/common';
import type {
  ChromeBrowserDto,
  SessionChromeBrowserDto,
} from '@claude-remote-manager/shared-types';
import { DATABASE, type AppDatabase } from '../db/database';
import { chromeBrowserLists, sessionChromeBrowsers } from '../db/schema';

/** The latest list of an account's connected browsers. */
export interface ChromeBrowserList {
  browsers: ChromeBrowserDto[];
  seenAt: Date;
}

/**
 * What the app read of Claude in Chrome (see the tables): the latest
 * browser list per account and the browser each session uses. Both are
 * small and read for every session DTO, so they are kept in memory too.
 */
@Injectable()
export class ChromeBrowserRepository {
  private lists: Map<string, ChromeBrowserList> | null = null;
  private sessions: Map<string, SessionChromeBrowserDto> | null = null;

  constructor(@Inject(DATABASE) private readonly db: AppDatabase) {}

  /** The latest list of an account's browsers, `null` while none. */
  list(accountId: string): ChromeBrowserList | null {
    return this.loadLists().get(accountId) ?? null;
  }

  /** The accounts that have a list. */
  listedAccounts(): string[] {
    return [...this.loadLists().keys()];
  }

  saveList(accountId: string, list: ChromeBrowserList): void {
    this.db
      .insert(chromeBrowserLists)
      .values({ accountId, browsers: list.browsers, seenAt: list.seenAt })
      .onConflictDoUpdate({
        target: chromeBrowserLists.accountId,
        set: { browsers: list.browsers, seenAt: list.seenAt },
      })
      .run();
    this.loadLists().set(accountId, list);
  }

  /** The browser a session uses, `null` while unknown. */
  forSession(sessionId: string): SessionChromeBrowserDto | null {
    return this.loadSessions().get(sessionId) ?? null;
  }

  saveForSession(sessionId: string, browser: SessionChromeBrowserDto): void {
    const at = new Date(browser.at);
    this.db
      .insert(sessionChromeBrowsers)
      .values({
        sessionId,
        accountId: browser.accountId,
        deviceId: browser.deviceId,
        name: browser.name,
        at,
      })
      .onConflictDoUpdate({
        target: sessionChromeBrowsers.sessionId,
        set: {
          accountId: browser.accountId,
          deviceId: browser.deviceId,
          name: browser.name,
          at,
        },
      })
      .run();
    this.loadSessions().set(sessionId, browser);
  }

  /** Forgets the lists of accounts that are gone (their rows went too). */
  keepAccounts(ids: ReadonlySet<string>): void {
    for (const id of this.loadLists().keys()) {
      if (!ids.has(id)) {
        this.lists?.delete(id);
      }
    }
  }

  /** Forgets a session deleted for good (its row went with it). */
  forgetSession(sessionId: string): void {
    this.sessions?.delete(sessionId);
  }

  private loadLists(): Map<string, ChromeBrowserList> {
    if (!this.lists) {
      this.lists = new Map(
        this.db
          .select()
          .from(chromeBrowserLists)
          .all()
          .map((row) => [
            row.accountId,
            { browsers: row.browsers, seenAt: row.seenAt },
          ]),
      );
    }
    return this.lists;
  }

  private loadSessions(): Map<string, SessionChromeBrowserDto> {
    if (!this.sessions) {
      this.sessions = new Map(
        this.db
          .select()
          .from(sessionChromeBrowsers)
          .all()
          .map((row) => [
            row.sessionId,
            {
              accountId: row.accountId,
              deviceId: row.deviceId,
              name: row.name,
              at: row.at.toISOString(),
            },
          ]),
      );
    }
    return this.sessions;
  }
}
