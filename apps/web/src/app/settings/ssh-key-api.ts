import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type { SshKeyDto } from '@claude-remote-manager/shared-types';

/** REST client for the SSH key of the server's user. */
@Injectable({ providedIn: 'root' })
export class SshKeyApi {
  private readonly http = inject(HttpClient);

  status(): Observable<SshKeyDto> {
    return this.http.get<SshKeyDto>('/api/ssh-key');
  }

  create(): Observable<SshKeyDto> {
    return this.http.post<SshKeyDto>('/api/ssh-key', {});
  }

  addToGitHub(): Observable<SshKeyDto> {
    return this.http.post<SshKeyDto>('/api/ssh-key/github', {});
  }
}
