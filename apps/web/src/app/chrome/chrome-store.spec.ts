import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type {
  ChromeAccountBrowsersDto,
  ChromeBrowsersResponse,
} from '@claude-remote-manager/shared-types';
import { WEBSOCKET_FACTORY } from '../sessions/session-socket';
import {
  FakeWebSocket,
  fakeWebSocketFactory,
} from '../sessions/testing/fake-websocket';
import { ChromeStore } from './chrome-store';

const account = (
  accountId: string,
  names: string[],
): ChromeAccountBrowsersDto => ({
  accountId,
  list: {
    browsers: names.map((name) => ({
      deviceId: `id-${name}`,
      name,
      osPlatform: null,
    })),
    seenAt: '2026-12-18T10:00:00.000Z',
  },
  paired: null,
});

describe('ChromeStore', () => {
  let http: HttpTestingController;
  let store: ChromeStore;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ChromeStore);
  });

  afterEach(() => http.verify());

  const names = (accountId: string) =>
    store
      .accounts()
      .get(accountId)
      ?.list?.browsers.map((browser) => browser.name);

  it('loads once and follows the frames', () => {
    store.start();
    store.start();
    http.expectOne('/api/chrome').flush({
      enabled: true,
      accounts: [account('main', ['Laptop'])],
    } satisfies ChromeBrowsersResponse);
    expect(store.enabled()).toBe(true);
    expect(names('main')).toEqual(['Laptop']);

    FakeWebSocket.last.open();
    FakeWebSocket.last.receive({
      type: 'chrome.browsers',
      account: account('main', ['Laptop', 'Devbox']),
    });
    expect(names('main')).toEqual(['Laptop', 'Devbox']);
  });

  it('keeps a frame that came while loading, and loads again after a reconnect', () => {
    vi.useFakeTimers();
    store.start();
    const first = http.expectOne('/api/chrome');
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive({
      type: 'chrome.browsers',
      account: account('main', ['Newer']),
    });
    first.flush({
      enabled: true,
      accounts: [account('main', ['Older']), account('work', ['Work'])],
    } satisfies ChromeBrowsersResponse);
    expect(names('main')).toEqual(['Newer']);
    expect(names('work')).toEqual(['Work']);

    const old = FakeWebSocket.last;
    old.close();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.last).not.toBe(old);
    FakeWebSocket.last.open();
    http.expectOne('/api/chrome').flush({
      enabled: true,
      accounts: [account('main', ['Reloaded'])],
    } satisfies ChromeBrowsersResponse);
    expect(names('main')).toEqual(['Reloaded']);
    vi.useRealTimers();
  });

  it('drops an older load that answers after a newer one', () => {
    vi.useFakeTimers();
    store.start();
    FakeWebSocket.last.open();
    FakeWebSocket.last.close();
    vi.advanceTimersByTime(60_000);
    FakeWebSocket.last.open();
    const [older, newer] = http.match('/api/chrome');
    newer.flush({
      enabled: true,
      accounts: [account('main', ['Newer'])],
    } satisfies ChromeBrowsersResponse);
    older.flush({
      enabled: false,
      accounts: [account('main', ['Older'])],
    } satisfies ChromeBrowsersResponse);
    expect(names('main')).toEqual(['Newer']);
    expect(store.enabled()).toBe(true);
    vi.useRealTimers();
  });
});
