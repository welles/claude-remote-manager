import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import type {
  ChromeAccountBrowsersDto,
  ChromeBrowsersResponse,
} from '@claude-remote-manager/shared-types';
import { SessionSocket } from '../sessions/session-socket';

/**
 * Claude in Chrome's browsers per account, for the whole app: loaded on
 * the first use and on every (re)connect of the socket, then updated
 * through `chrome.browsers` frames.
 */
@Injectable({ providedIn: 'root' })
export class ChromeStore {
  private readonly http = inject(HttpClient);
  private readonly socket = inject(SessionSocket);
  private started = false;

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
    this.socket.messages$.subscribe((message) => {
      if (message.type === 'hello') {
        // Changes may have been missed while disconnected.
        this.load();
      } else if (message.type === 'chrome.browsers') {
        this.accounts.update((accounts) =>
          new Map(accounts).set(message.account.accountId, message.account),
        );
      }
    });
    this.load();
  }

  private load(): void {
    this.http.get<ChromeBrowsersResponse>('/api/chrome').subscribe({
      next: (response) => {
        this.enabled.set(response.enabled);
        this.accounts.set(
          new Map(
            response.accounts.map((account) => [account.accountId, account]),
          ),
        );
      },
      // Older servers have no such route: the section stays hidden.
      error: () => undefined,
    });
  }
}
