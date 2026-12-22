import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type {
  KeepSessionSecretRequest,
  PermissionResponseResult,
  SessionDto,
  SessionSecretValue,
} from '@claude-remote-manager/shared-types';

const path = (sessionId: string) =>
  `/api/sessions/${encodeURIComponent(sessionId)}`;

/** REST client for the secrets of a single session. */
@Injectable({ providedIn: 'root' })
export class SessionSecretsApi {
  private readonly http = inject(HttpClient);

  /** Enters the value a `request_secret` call waits for. */
  provide(
    sessionId: string,
    requestId: string,
    value: string,
  ): Observable<PermissionResponseResult> {
    return this.http.post<PermissionResponseResult>(
      `${path(sessionId)}/secret-requests/${encodeURIComponent(requestId)}`,
      { value },
    );
  }

  /** The value of a secret the agent handed over. */
  value(sessionId: string, secretId: string): Observable<SessionSecretValue> {
    return this.http.post<SessionSecretValue>(
      `${path(sessionId)}/secrets/${encodeURIComponent(secretId)}/value`,
      {},
    );
  }

  /** Stores it as an app-wide secret too. */
  keep(
    sessionId: string,
    secretId: string,
    request: KeepSessionSecretRequest,
  ): Observable<SessionDto> {
    return this.http.post<SessionDto>(
      `${path(sessionId)}/secrets/${encodeURIComponent(secretId)}/keep`,
      request,
    );
  }
}
