import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type {
  GitHubLoginDto,
  GitHubRepositoryListResponse,
  GitHubStatusDto,
} from '@claude-remote-manager/shared-types';

/** REST client for the GitHub login's status and repositories. */
@Injectable({ providedIn: 'root' })
export class GitHubApi {
  private readonly http = inject(HttpClient);

  /** `refresh` reads GitHub again instead of the server's short cache. */
  status(refresh = false): Observable<GitHubStatusDto> {
    return this.http.get<GitHubStatusDto>('/api/github/status', {
      params: refresh ? new HttpParams().set('refresh', '1') : undefined,
    });
  }

  /** The login from the UI (`gh auth login --web`). */
  loginState(): Observable<GitHubLoginDto> {
    return this.http.get<GitHubLoginDto>('/api/github/login');
  }

  startLogin(): Observable<GitHubLoginDto> {
    return this.http.post<GitHubLoginDto>('/api/github/login', {});
  }

  cancelLogin(): Observable<GitHubLoginDto> {
    return this.http.delete<GitHubLoginDto>('/api/github/login');
  }

  repositories(
    query: string,
    options: {
      page?: number;
      perPage?: number;
      refresh?: boolean;
      /** Only those not registered here (before paginating). */
      unregistered?: boolean;
    } = {},
  ): Observable<GitHubRepositoryListResponse> {
    let params = new HttpParams().set('query', query);
    if (options.page) {
      params = params.set('page', options.page);
    }
    if (options.perPage) {
      params = params.set('perPage', options.perPage);
    }
    if (options.refresh) {
      params = params.set('refresh', 'true');
    }
    if (options.unregistered) {
      params = params.set('unregistered', 'true');
    }
    return this.http.get<GitHubRepositoryListResponse>(
      '/api/github/repositories',
      { params },
    );
  }
}
