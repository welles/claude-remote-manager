import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import {
  type HealthResponse,
  webBuildIdOfHtml,
} from '@claude-remote-manager/shared-types';
import { SessionSocket, WEBSOCKET_FACTORY } from '../sessions/session-socket';
import {
  FakeWebSocket,
  fakeWebSocketFactory,
} from '../sessions/testing/fake-websocket';
import {
  AppVersion,
  OWN_BUILD,
  PAGE_LOADER,
  RELOAD_GUARD_MS,
  RELOAD_KEY,
  STARTUP_WINDOW_MS,
  ownBuild,
} from './app-version';
import { UnsavedWork } from './unsaved-work';

@Component({ template: '' })
class Empty {}

const OLD = 'main-AAAAAAAA.js styles-AAAAAAAA.css';
const NEW = 'main-BBBBBBBB.js styles-BBBBBBBB.css';

const health = (webBuild: string | null): HealthResponse => ({
  status: 'ok',
  version: '0.0.0',
  commit: null,
  commitTime: null,
  webBuild,
});

describe('AppVersion', () => {
  let now: number;
  let loads: (string | undefined)[];
  let version: AppVersion;
  let http: HttpTestingController;

  function setUp(own: string | null = OLD): void {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: '**', component: Empty }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
        { provide: OWN_BUILD, useValue: own },
        { provide: PAGE_LOADER, useValue: (url?: string) => loads.push(url) },
      ],
    });
    version = TestBed.inject(AppVersion);
    version.now = () => now;
    version.loadedAt = now;
    http = TestBed.inject(HttpTestingController);
  }

  /** Answers the pending health check; resolves when it is handled. */
  async function answer(webBuild: string | null): Promise<void> {
    const pending = version.check();
    http.expectOne('/api/health').flush(health(webBuild));
    await pending;
  }

  /** Lets a flushed check finish. */
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  beforeEach(() => {
    now = 1_000_000;
    loads = [];
    FakeWebSocket.instances = [];
    sessionStorage.clear();
  });
  afterEach(() => sessionStorage.clear());

  it('reads its own build from the page', () => {
    const page = document.implementation.createHTMLDocument('');
    page.head.innerHTML =
      '<link rel="stylesheet" href="styles-AAAAAAAA.css"><link rel="icon" href="favicon.svg">';
    page.body.innerHTML =
      '<script src="main-AAAAAAAA.js" type="module"></script><script src="chunk-CCCCCCCC.js"></script>';
    expect(ownBuild(page)).toBe(OLD);
    expect(ownBuild(document.implementation.createHTMLDocument(''))).toBeNull();
  });

  it('reads the same build as the server from a production index.html', () => {
    // As Angular builds it, also with inlined critical CSS.
    for (const head of [
      '<link rel="stylesheet" href="styles-DPI627JH.css">',
      '<link rel="stylesheet" href="styles-DPI627JH.css" media="print" onload="this.media=\'all\'"><noscript><link rel="stylesheet" href="styles-DPI627JH.css"></noscript>',
    ]) {
      const html =
        `<!doctype html><html><head><link rel="icon" href="favicon.ico">${head}` +
        '<link rel="modulepreload" href="chunk-AB12CD34.js"><link rel="manifest" href="manifest.webmanifest"></head>' +
        '<body><app-root></app-root><script src="main-W4PDXLUR.js" type="module"></script></body></html>';
      const page = new DOMParser().parseFromString(html, 'text/html');
      expect(ownBuild(page)).toBe('main-W4PDXLUR.js styles-DPI627JH.css');
      expect(webBuildIdOfHtml(html)).toBe(ownBuild(page));
    }
  });

  it('never reloads by itself while there is unsaved work', async () => {
    setUp();
    let unsaved = true;
    TestBed.inject(UnsavedWork).register(() => unsaved);
    version.start();
    http.expectOne('/api/health').flush(health(NEW));
    await settle();
    expect(version.outdated()).toBe(true);
    expect(loads).toEqual([]);
    void TestBed.inject(Router).navigateByUrl('/settings');
    expect(loads).toEqual([]);

    // Sent or discarded: the next page loads in full.
    unsaved = false;
    void TestBed.inject(Router).navigateByUrl('/usage');
    expect(loads).toEqual(['/usage']);
  });

  it('never reloads by itself without storage for its guard', async () => {
    setUp();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    await answer(NEW);
    expect(version.outdated()).toBe(true);
    expect(loads).toEqual([]);
    vi.restoreAllMocks();
  });

  it('stays quiet while the server serves the same build', async () => {
    setUp();
    await answer(OLD);
    await answer(null);
    expect(version.outdated()).toBe(false);
    expect(loads).toEqual([]);
  });

  it('reloads by itself right after the start, once a minute at most', async () => {
    setUp();
    await answer(NEW);
    expect(version.outdated()).toBe(true);
    expect(loads).toEqual([undefined]);
    expect(sessionStorage.getItem(RELOAD_KEY)).toBe(String(now));

    // The reloaded page still got the old build (a stale cache): no loop.
    loads = [];
    TestBed.resetTestingModule();
    now += 5_000;
    setUp();
    await answer(NEW);
    expect(version.outdated()).toBe(true);
    expect(loads).toEqual([]);

    // The banner's button always reloads.
    version.reload();
    expect(loads).toEqual([undefined]);
  });

  it('later only offers to reload, and loads the next page in full', async () => {
    setUp();
    version.start();
    http.expectOne('/api/health').flush(health(OLD));
    await settle();
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/sessions');

    now += STARTUP_WINDOW_MS + 1;
    await answer(NEW);
    expect(version.outdated()).toBe(true);
    expect(loads).toEqual([]);

    // Only the query changes (the page's own state): no reload.
    await router.navigateByUrl('/sessions?filter=x');
    expect(loads).toEqual([]);
    void router.navigateByUrl('/settings');
    expect(loads).toEqual(['/settings']);
  });

  it('does not load the next page in full right after an automatic reload', async () => {
    setUp();
    version.start();
    http.expectOne('/api/health').flush(health(OLD));
    await settle();
    now += STARTUP_WINDOW_MS + 1;
    // Reloaded by itself a moment ago (a page that still got the old build).
    sessionStorage.setItem(RELOAD_KEY, String(now - RELOAD_GUARD_MS + 1_000));
    await answer(NEW);
    void TestBed.inject(Router).navigateByUrl('/settings');
    expect(loads).toEqual([]);
  });

  it('asks again when the page becomes visible and when the server is back', async () => {
    setUp();
    version.start();
    http.expectOne('/api/health').flush(health(OLD));
    await settle();

    document.dispatchEvent(new Event('visibilitychange'));
    http.expectOne('/api/health').flush(health(OLD));
    await settle();

    TestBed.inject(SessionSocket).connect();
    FakeWebSocket.last.open();
    http.expectOne('/api/health').flush(health(OLD));
  });

  it('does nothing for a development build or a failed check', async () => {
    setUp(null);
    version.start();
    http.expectNone('/api/health');
    await answer(NEW);
    expect(loads).toEqual([]);
    expect(version.outdated()).toBe(false);

    TestBed.resetTestingModule();
    setUp();
    const pending = version.check();
    http
      .expectOne('/api/health')
      .flush('', { status: 502, statusText: 'Bad Gateway' });
    await pending;
    expect(version.outdated()).toBe(false);
  });
});
