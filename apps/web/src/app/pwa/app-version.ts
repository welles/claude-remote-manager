import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  DestroyRef,
  Injectable,
  InjectionToken,
  inject,
  signal,
} from '@angular/core';
import { NavigationError, NavigationStart, Router } from '@angular/router';
import { filter, firstValueFrom } from 'rxjs';
import {
  type HealthResponse,
  webBuildId,
} from '@claude-remote-manager/shared-types';
import { SessionSocket } from '../sessions/session-socket';
import { UnsavedWork } from './unsaved-work';

/** A mismatch this soon after the page loaded reloads it right away. */
export const STARTUP_WINDOW_MS = 15_000;
/** At most one automatic reload in this time (no loop on a stale cache). */
export const RELOAD_GUARD_MS = 60_000;
/** While the page is visible, ask this often. */
export const CHECK_INTERVAL_MS = 10 * 60_000;
/** When the last automatic reload happened (per tab). */
export const RELOAD_KEY = 'crm-version-reload';

/** The build this page runs: from the scripts and stylesheets that loaded it. */
export function ownBuild(document: Document): string | null {
  const references = [
    ...document.querySelectorAll('script[src], link[rel~="stylesheet"][href]'),
  ].map(
    (element) =>
      element.getAttribute('src') ?? element.getAttribute('href') ?? '',
  );
  return webBuildId(references);
}

/** The build this page runs; replaceable in tests. */
export const OWN_BUILD = new InjectionToken<string | null>('OWN_BUILD', {
  providedIn: 'root',
  factory: () => ownBuild(inject(DOCUMENT)),
});

/** Loads the page again (a URL: that page), replaceable in tests. */
export const PAGE_LOADER = new InjectionToken<(url?: string) => void>(
  'PAGE_LOADER',
  {
    providedIn: 'root',
    factory: () => (url?: string) =>
      url === undefined ? location.reload() : location.assign(url),
  },
);

/** The path of an app URL, without query and fragment. */
function pathOf(url: string): string {
  return url.split(/[?#]/)[0];
}

/**
 * Notices when the server serves a newer build of the app than this page
 * runs (a deploy while the page was open, or a stale cache) and gets the new
 * one:
 * - right after the start, the page is simply loaded again; at most once a
 *   minute, so a cache that still serves the old build cannot loop;
 * - later, the next navigation to another page loads that page in full, as
 *   does a navigation that failed (a file of the old build is gone);
 * - until then a banner offers "Reload".
 * The app never loads a page by itself while it holds unsaved work (see
 * {@link UnsavedWork}: unsent text or attachments, a shared prefill) or is
 * offline; the banner stays then.
 *
 * Asked at the start, when the page becomes visible or the browser goes
 * online, when the connection to the server opens again (a deploy restarts
 * the server), and every {@link CHECK_INTERVAL_MS} while visible.
 */
@Injectable({ providedIn: 'root' })
export class AppVersion {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly socket = inject(SessionSocket);
  private readonly destroyRef = inject(DestroyRef);
  private readonly loadPage = inject(PAGE_LOADER);
  private readonly unsaved = inject(UnsavedWork);
  private readonly own = inject(OWN_BUILD);
  private started = false;
  private checking: Promise<void> | null = null;

  /** Clock, replaceable in tests. */
  now: () => number = () => Date.now();
  /** When the page loaded, on the clock of {@link now}. */
  loadedAt = Math.round(performance.timeOrigin);

  /** The server serves a newer build than this page runs. */
  readonly outdated = signal(false);

  start(): void {
    const window = this.document.defaultView;
    if (this.started || !window || this.own === null) {
      return;
    }
    this.started = true;
    void this.check();

    const onVisible = () => {
      if (this.document.visibilityState === 'visible') {
        void this.check();
      }
    };
    const onOnline = () => void this.check();
    this.document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const timer = window.setInterval(onVisible, CHECK_INTERVAL_MS);
    const connection = this.socket.connectedChanges$
      .pipe(filter(Boolean))
      .subscribe(() => void this.check());
    const navigation = this.router.events.subscribe((event) => {
      if (
        event instanceof NavigationStart &&
        this.outdated() &&
        pathOf(event.url) !== pathOf(this.router.url) &&
        this.mayReloadByItself()
      ) {
        this.reload(event.url);
      } else if (event instanceof NavigationError) {
        // E.g. a page's code of the old build that the server no longer has.
        void this.check().then(() => {
          if (this.outdated() && this.mayReloadByItself()) {
            this.reload(event.url);
          }
        });
      }
    });
    this.destroyRef.onDestroy(() => {
      this.document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(timer);
      connection.unsubscribe();
      navigation.unsubscribe();
    });
  }

  /** Asks the server which build it serves. */
  check(): Promise<void> {
    this.checking ??= firstValueFrom(
      this.http.get<HealthResponse>('/api/health', {
        headers: { 'Cache-Control': 'no-cache' },
      }),
    )
      .then((health) => this.compare(health.webBuild))
      .catch(() => undefined)
      .finally(() => (this.checking = null));
    return this.checking;
  }

  /** Loads the new build: this page, or `url`. */
  reload(url?: string): void {
    try {
      sessionStorage.setItem(RELOAD_KEY, String(this.now()));
    } catch {
      // Storage unavailable: reloads by the app stay off (no loop guard).
    }
    this.loadPage(url);
  }

  private compare(served: string | null): void {
    if (served === null || this.own === null || served === this.own) {
      return;
    }
    this.outdated.set(true);
    if (
      this.now() - this.loadedAt < STARTUP_WINDOW_MS &&
      this.mayReloadByItself()
    ) {
      this.reload();
    }
  }

  private mayReloadByItself(): boolean {
    if (!navigator.onLine || this.unsaved.any()) {
      return false;
    }
    let last: number;
    try {
      last = Number(sessionStorage.getItem(RELOAD_KEY));
    } catch {
      // Without storage the guard against a loop cannot work: only by hand.
      return false;
    }
    return !(this.now() - last < RELOAD_GUARD_MS);
  }
}
