import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type {
  DesktopStatusDto,
  DesktopWindowDto,
} from '@claude-remote-manager/shared-types';

@Injectable({ providedIn: 'root' })
export class DesktopApi {
  private readonly http = inject(HttpClient);

  status(): Observable<DesktopStatusDto> {
    return this.http.get<DesktopStatusDto>('/api/desktop');
  }

  windows(): Observable<DesktopWindowDto[]> {
    return this.http.get<DesktopWindowDto[]>('/api/desktop/windows');
  }

  /** Brings the window to the front, maximized. */
  activate(id: string): Observable<void> {
    return this.http.post<void>(
      `/api/desktop/windows/${encodeURIComponent(id)}/activate`,
      null,
    );
  }

  startChrome(): Observable<void> {
    return this.http.post<void>('/api/desktop/chrome/start', null);
  }
}
