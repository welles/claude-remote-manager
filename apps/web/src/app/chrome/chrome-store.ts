import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import type {
  ChromeAccountBrowsersDto,
  ChromeBrowsersResponse,
} from '@claude-remote-manager/shared-types';
import { SessionSocket } from '../sessions/session-socket';

/**
 * Claude in Chrome's browsers per account, for the whole app: loaded on
 * the first use and again after a reconnect of the socket (frames may
 * have been missed), updated through `chrome.browsers` frames.
 */
@Injectable({ providedIn: 'root' })
export class ChromeStore {
  private readonly http = inject(HttpClient);
  private readonly socket = inject(SessionSocket);
  private started = false;
  /** Counts loads and frames, to tell which of them is newer. */
  private clock = 0;
  /** When each account's last frame came (see {@link clock}). */
  private readonly frames = new Map<string, number>();
  /** The latest load (an older response that comes later is dropped). */
  private latestLoad = 0;

  /** Whether sessions run with Claude in Chrome; `false` until loaded. */
  readonly enabled = signal(false);
  /** By account ID. */
  readonly accounts = signal<ReadonlyMap<string, ChromeAccountBrowsersDto>>(
    new Map(),
  );

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.socket.connect();
    // The first connection comes with the first load.
    let reconnect = this.socket.connected();
    this.socket.connectedChanges$.subscribe((connected) => {
      if (connected && reconnect) {
        // Changes may have been missed while disconnected.
        this.load();
      }
      reconnect ||= connected;
    });
    this.socket.messages$.subscribe((message) => {
      if (message.type === 'chrome.browsers') {
        this.frames.set(message.account.accountId, ++this.clock);
        this.accounts.update((accounts) =>
          new Map(accounts).set(message.account.accountId, message.account),
        );
      }
    });
    this.load();
  }

  private load(): void {
    const requested = ++this.clock;
    this.latestLoad = requested;
    this.http.get<ChromeBrowsersResponse>('/api/chrome').subscribe({
      next: (response) => {
        if (requested < this.latestLoad) {
          return;
        }
        this.enabled.set(response.enabled);
        const current = this.accounts();
        this.accounts.set(
          new Map(
            response.accounts.map((account) => [
              account.accountId,
              // A frame that came during the request is newer.
              (this.frames.get(account.accountId) ?? 0) > requested
                ? (current.get(account.accountId) ?? account)
                : account,
            ]),
          ),
        );
      },
      // Older servers have no such route: the section stays hidden.
      error: () => undefined,
    });
  }
}
