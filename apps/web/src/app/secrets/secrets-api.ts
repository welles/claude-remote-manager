import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type {
  SaveSecretRequest,
  SecretDto,
  SecretListResponse,
} from '@claude-remote-manager/shared-types';

const path = (id: string) => `/api/secrets/${encodeURIComponent(id)}`;

/** REST client for secrets (values are write-only). */
@Injectable({ providedIn: 'root' })
export class SecretsApi {
  private readonly http = inject(HttpClient);

  list(): Observable<SecretListResponse> {
    return this.http.get<SecretListResponse>('/api/secrets');
  }

  get(id: string): Observable<SecretDto> {
    return this.http.get<SecretDto>(path(id));
  }

  create(request: SaveSecretRequest): Observable<SecretDto> {
    return this.http.post<SecretDto>('/api/secrets', request);
  }

  update(id: string, request: SaveSecretRequest): Observable<SecretDto> {
    return this.http.put<SecretDto>(path(id), request);
  }

  delete(id: string): Observable<void> {
    return this.http.delete<void>(path(id));
  }
}
