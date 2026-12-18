import { Injectable, Logger, Optional } from '@nestjs/common';
import { readFile, stat } from 'node:fs/promises';
import { Subject } from 'rxjs';
import type {
  ChromeAccountBrowsersDto,
  SessionEvent,
  SessionEventInput,
} from '@claude-remote-manager/shared-types';
import { AccountsService } from '../accounts/accounts.service';
import { DesktopService } from '../desktop/desktop.service';
import { ChromeBrowserRepository } from './chrome-browser.repository';
import {
  chromeBrowserTool,
  parseBrowserList,
  parseSelectedName,
  selectedDeviceId,
  type ChromeBrowserTool,
} from './chrome-tool-results';

/** When the remembered browser is read again after a pick. */
export const PAIRED_RECHECK_MS = 2000;

/** What the service needs of the sessions. */
export interface ChromeSessions {
  /** See `SessionsService.chromeAccountOf`. */
  chromeAccountOf(sessionId: string): string | null;
  publishUpdate(sessionId: string): void;
}

/** A browser tool call waiting for its result. */
interface PendingCall {
  tool: ChromeBrowserTool;
  input: unknown;
}

/**
 * Claude in Chrome for the session view, information only: reads from the
 * sessions' browser tool calls which browsers are connected to an account
 * (the latest `list_connected_browsers` of any of its sessions) and which
 * one each session uses, and the browser Claude Code remembers per
 * account (its state file). Changes go out as `changes$` (accounts) and
 * session updates.
 */
@Injectable()
export class ChromeBrowsersService {
  private readonly logger = new Logger(ChromeBrowsersService.name);
  /** Browser tool calls without result yet, by session and tool use. */
  private readonly pending = new Map<string, Map<string, PendingCall>>();
  /** The remembered browser per state file, with the file's mtime. */
  private readonly paired = new Map<
    string,
    { mtimeMs: number; paired: ChromeAccountBrowsersDto['paired'] }
  >();
  private readonly changes = new Subject<ChromeAccountBrowsersDto>();
  /** The remembered browser last sent per account. */
  private readonly published = new Map<
    string,
    ChromeAccountBrowsersDto['paired']
  >();
  private sessions: ChromeSessions | null = null;

  /** An account's browsers after a change. */
  readonly changes$ = this.changes.asObservable();

  constructor(
    private readonly repository: ChromeBrowserRepository,
    @Optional() private readonly desktop?: DesktopService,
    @Optional() private readonly accounts?: AccountsService,
  ) {}

  /** The clock (replaced in tests). */
  now: () => Date = () => new Date();

  /** Whether Claude Code sessions run with Claude in Chrome here. */
  get enabled(): boolean {
    return this.desktop?.chromeEnabled === true;
  }

  /** Connects the sessions (set by the sessions module). */
  attach(sessions: ChromeSessions): void {
    this.sessions = sessions;
    // Lists of removed accounts went with them.
    this.accounts?.changes$.subscribe((accounts) =>
      this.repository.keepAccounts(
        new Set(accounts.map((account) => account.id)),
      ),
    );
  }

  /** What the app knows of the browsers of every account it has seen. */
  async all(): Promise<ChromeAccountBrowsersDto[]> {
    // The Claude accounts (lists of removed ones go with them).
    const ids = this.accounts
      ? this.accounts
          .list()
          .filter((account) => account.provider === 'claude')
          .map((account) => account.id)
      : this.repository.listedAccounts();
    return Promise.all(ids.map((id) => this.forAccount(id)));
  }

  async forAccount(accountId: string): Promise<ChromeAccountBrowsersDto> {
    const paired = await this.readPaired(accountId);
    // Read after the wait: a newer list may have come meanwhile.
    const list = this.repository.list(accountId);
    return {
      accountId,
      list: list
        ? { browsers: list.browsers, seenAt: list.seenAt.toISOString() }
        : null,
      paired,
    };
  }

  /** Follows a session's events (tool calls and results). */
  observe(sessionId: string, event: SessionEvent | SessionEventInput): void {
    switch (event.type) {
      case 'tool.call': {
        const tool = chromeBrowserTool(event.name);
        if (tool) {
          let calls = this.pending.get(sessionId);
          if (!calls) {
            calls = new Map();
            this.pending.set(sessionId, calls);
          }
          calls.set(event.toolUseId, { tool, input: event.input });
        }
        return;
      }
      case 'tool.result': {
        const calls = this.pending.get(sessionId);
        const call = calls?.get(event.toolUseId);
        if (!call) {
          return;
        }
        calls?.delete(event.toolUseId);
        if (calls?.size === 0) {
          this.pending.delete(sessionId);
        }
        if (event.truncated && call.tool === 'list_connected_browsers') {
          // Cut in the middle of the JSON: the old list stays.
          this.logger.warn(
            `The browser list of ${sessionId} was too long to read`,
          );
        } else if (!event.isError) {
          void this.recordResult(sessionId, call, event.content).catch(
            (error: unknown) =>
              this.logger.warn(
                `Could not record the Chrome browsers of ${sessionId}: ${String(error)}`,
              ),
          );
        }
        return;
      }
      case 'turn.result':
        // Calls of an interrupted turn get no result.
        this.pending.delete(sessionId);
        return;
      default:
        return;
    }
  }

  /** Forgets a session deleted for good. */
  forget(sessionId: string): void {
    this.pending.delete(sessionId);
    this.repository.forgetSession(sessionId);
  }

  private async recordResult(
    sessionId: string,
    call: PendingCall,
    content: string,
  ): Promise<void> {
    const accountId = this.sessions?.chromeAccountOf(sessionId) ?? null;
    if (!accountId) {
      return;
    }
    const at = this.now();
    let inUse: { deviceId: string | null; name: string } | null = null;
    let listChanged = false;
    switch (call.tool) {
      case 'list_connected_browsers': {
        const list = parseBrowserList(content);
        if (!list) {
          return;
        }
        this.repository.saveList(accountId, {
          browsers: list.browsers,
          seenAt: at,
        });
        listChanged = true;
        inUse = list.inUse
          ? { deviceId: list.inUse.deviceId, name: list.inUse.name }
          : null;
        break;
      }
      case 'select_browser': {
        const name = parseSelectedName(content);
        if (!name) {
          return;
        }
        inUse = { deviceId: selectedDeviceId(call.input), name };
        break;
      }
      case 'switch_browser': {
        const name = parseSelectedName(content);
        if (!name) {
          return;
        }
        // Only the name is reported: the account's list may know its ID.
        const known = this.repository
          .list(accountId)
          ?.browsers.filter((browser) => browser.name === name);
        inUse = {
          deviceId: known?.length === 1 ? known[0].deviceId : null,
          name,
        };
        break;
      }
    }
    if (inUse) {
      // Also the same browser again: its time tells which process used it.
      this.repository.saveForSession(sessionId, {
        ...inUse,
        accountId,
        at: at.toISOString(),
      });
      this.sessions?.publishUpdate(sessionId);
    }
    // A pick also changes the browser Claude Code remembers, maybe only
    // after the result: looked at again a little later.
    await this.publishAccount(accountId, listChanged);
    if (call.tool !== 'list_connected_browsers') {
      setTimeout(() => {
        void this.publishAccount(accountId, false).catch(() => undefined);
      }, PAIRED_RECHECK_MS).unref();
    }
  }

  /** Sends the account's browsers when they changed (or `force`). */
  private async publishAccount(
    accountId: string,
    force: boolean,
  ): Promise<void> {
    const account = await this.forAccount(accountId);
    // Against what was sent, not the file cache (loads refresh that too).
    const before = this.published.get(accountId) ?? null;
    if (
      force ||
      before?.deviceId !== account.paired?.deviceId ||
      before?.name !== account.paired?.name
    ) {
      this.published.set(accountId, account.paired);
      this.changes.next(account);
    }
  }

  private stateFileOf(accountId: string): string | null {
    return this.accounts?.claudeStateFile(accountId) ?? null;
  }

  /**
   * The browser Claude Code remembers for the account (`chromeExtension`
   * in its state file), read again when the file changed.
   */
  private async readPaired(
    accountId: string,
  ): Promise<ChromeAccountBrowsersDto['paired']> {
    const file = this.stateFileOf(accountId);
    if (!file) {
      return null;
    }
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      this.paired.delete(file);
      return null;
    }
    const cached = this.paired.get(file);
    if (cached?.mtimeMs === mtimeMs) {
      return cached.paired;
    }
    let paired: ChromeAccountBrowsersDto['paired'] = null;
    try {
      paired = pairedOf(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      // Being written, or not JSON: nothing remembered.
    }
    this.paired.set(file, { mtimeMs, paired });
    return paired;
  }
}

/** `chromeExtension.pairedDeviceId`/`pairedDeviceName` of a state file. */
export function pairedOf(state: unknown): ChromeAccountBrowsersDto['paired'] {
  if (typeof state !== 'object' || state === null) {
    return null;
  }
  const extension = (state as Record<string, unknown>)['chromeExtension'];
  if (typeof extension !== 'object' || extension === null) {
    return null;
  }
  const { pairedDeviceId, pairedDeviceName } = extension as Record<
    string,
    unknown
  >;
  if (typeof pairedDeviceId !== 'string' || !pairedDeviceId) {
    return null;
  }
  return {
    deviceId: pairedDeviceId.slice(0, 200),
    name:
      typeof pairedDeviceName === 'string' && pairedDeviceName
        ? pairedDeviceName.slice(0, 200)
        : null,
  };
}
