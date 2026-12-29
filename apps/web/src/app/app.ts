import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  NavigationEnd,
  Router,
  RouterLink,
  RouterOutlet,
} from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { MatButtonModule } from '@angular/material/button';
import type { DesktopStatusDto } from '@claude-remote-manager/shared-types';
import { AccessSession } from './pwa/access-session';
import { AppVersion } from './pwa/app-version';
import { NeedsYouCount } from './pwa/needs-you';
import { SessionSocket } from './sessions/session-socket';
import { AppBanner } from './ui/banner';
import { AppIcon, type IconName } from './ui/icon';
import { AppToasts } from './ui/toasts';

interface Destination {
  label: string;
  icon: IconName;
  link: string;
  /** URL prefixes that belong to the destination. */
  matches: (url: string) => boolean;
  testId: string;
}

const DESTINATIONS: Destination[] = [
  {
    label: 'Sessions',
    icon: 'sessions',
    link: '/',
    matches: (url) =>
      url === '/' ||
      url.startsWith('/?') ||
      url.startsWith('/sessions') ||
      url.startsWith('/remote/') ||
      url.startsWith('/new'),
    testId: 'nav-sessions',
  },
  {
    label: 'Repos',
    icon: 'repo',
    link: '/repositories',
    matches: (url) => url.startsWith('/repositories'),
    testId: 'nav-repositories',
  },
  {
    label: 'Usage',
    icon: 'chart',
    link: '/usage',
    matches: (url) => url.startsWith('/usage'),
    testId: 'usage-link',
  },
  {
    label: 'Desktop',
    icon: 'desktop',
    link: '/desktop',
    matches: (url) => url.startsWith('/desktop'),
    testId: 'nav-desktop',
  },
  {
    label: 'Settings',
    icon: 'settings',
    link: '/settings',
    matches: (url) =>
      url.startsWith('/settings') ||
      url.startsWith('/secrets') ||
      url.startsWith('/workspace'),
    testId: 'nav-settings',
  },
];

/** Pages with the bottom navigation on phones; the others are details. */
function isTopLevel(url: string): boolean {
  const path = url.split(/[?#]/)[0];
  return ['/', '/repositories', '/usage', '/desktop', '/settings'].includes(
    path,
  );
}

/**
 * The app shell: navigation (a rail from 840 px, a bottom bar on top-level
 * pages below), the global sign-in, offline and new-version banners, and
 * the page. Plain
 * HTML and CSS without Material modules, so the start bundle stays small;
 * each page renders its own app bar (`app-page-bar`).
 */
@Component({
  imports: [
    AppBanner,
    AppIcon,
    AppToasts,
    MatButtonModule,
    RouterLink,
    RouterOutlet,
  ],
  selector: 'app-root',
  templateUrl: './app.html',
  host: { class: 'block min-h-dvh' },
})
export class App {
  protected readonly access = inject(AccessSession);
  protected readonly version = inject(AppVersion);
  protected readonly needsYou = inject(NeedsYouCount).count;
  /** Whether the server has a desktop (the Desktop page is shown then). */
  private readonly desktop = signal(false);
  protected readonly destinations = computed(() =>
    DESTINATIONS.filter((item) => item.link !== '/desktop' || this.desktop()),
  );
  private readonly router = inject(Router);
  protected readonly url = signal(this.router.url);
  protected readonly topLevel = computed(() => isTopLevel(this.url()));
  private readonly top = viewChild<ElementRef<HTMLElement>>('top');
  private readonly main = viewChild<ElementRef<HTMLElement>>('main');

  constructor() {
    // The connection carries the presence (no notifications about what is
    // in front of the user) and keeps the badge current.
    inject(SessionSocket).connect();
    const injector = inject(Injector);
    let destroyed = false;
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => (destroyed = true));
    void import('./pwa/background').then((module) => {
      if (!destroyed) {
        module.startBackground(injector);
      }
    });
    addEventListener('online', () => void this.access.check());
    // Whether to show the Desktop page; asked again after a failure once
    // the server answers again (signed in again, back online).
    const http = inject(HttpClient);
    let desktopKnown = false;
    let desktopLoading = false;
    const loadDesktop = () => {
      if (desktopKnown || desktopLoading) {
        return;
      }
      desktopLoading = true;
      http.get<DesktopStatusDto>('/api/desktop').subscribe({
        next: (status) => {
          desktopKnown = true;
          desktopLoading = false;
          this.desktop.set(status.configured);
        },
        error: () => (desktopLoading = false),
      });
    };
    effect(() => {
      if (this.access.state() === 'ok') {
        untracked(loadDesktop);
      }
    });
    addEventListener('online', loadDesktop);
    const subscription = this.router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) {
        this.url.set(event.urlAfterRedirects);
        // A request that failed (e.g. while the server restarted) is
        // tried again with the next navigation.
        loadDesktop();
      }
    });
    destroyRef.onDestroy(() => subscription.unsubscribe());
    // Page bars stick below the banners: publish their height.
    afterNextRender(() => {
      const top = this.top()?.nativeElement;
      if (!top || typeof ResizeObserver === 'undefined') {
        return;
      }
      const observer = new ResizeObserver(() =>
        document.documentElement.style.setProperty(
          '--app-top-inset',
          `${top.offsetHeight}px`,
        ),
      );
      observer.observe(top);
      destroyRef.onDestroy(() => observer.disconnect());
    });
  }

  protected active(destination: Destination): boolean {
    return destination.matches(this.url());
  }

  /** Skip link: focus the page without changing the URL. */
  protected skip(event: Event): void {
    event.preventDefault();
    this.main()?.nativeElement.focus();
  }
}
