import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type {
  RemoteControlSettings,
  RemoteEventsPage,
  RemoteSessionsResponse,
  SendRemoteMessageRequest,
} from '@claude-remote-manager/shared-types';

const sessionPath = (accountId: string, id: string) =>
  `/api/remote-control/accounts/${encodeURIComponent(accountId)}/sessions/${encodeURIComponent(id)}`;

/** Claude Code sessions elsewhere, reached over Remote Control. */
@Injectable({ providedIn: 'root' })
export class RemoteControlApi {
  private readonly http = inject(HttpClient);

  settings(): Observable<RemoteControlSettings> {
    return this.http.get<RemoteControlSettings>('/api/remote-control/settings');
  }

  updateSettings(
    settings: RemoteControlSettings,
  ): Observable<RemoteControlSettings> {
    return this.http.patch<RemoteControlSettings>(
      '/api/remote-control/settings',
      settings,
    );
  }

  sessions(): Observable<RemoteSessionsResponse> {
    return this.http.get<RemoteSessionsResponse>(
      '/api/remote-control/sessions',
    );
  }

  eventsBefore(
    accountId: string,
    id: string,
    before: string,
  ): Observable<RemoteEventsPage> {
    return this.http.get<RemoteEventsPage>(
      `${sessionPath(accountId, id)}/events`,
      { params: { before } },
    );
  }

  send(
    accountId: string,
    id: string,
    message: SendRemoteMessageRequest,
  ): Observable<void> {
    return this.http.post<void>(
      `${sessionPath(accountId, id)}/messages`,
      message,
    );
  }
}
