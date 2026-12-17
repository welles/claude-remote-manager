import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { NeedsYouCount } from './pwa/needs-you';
import { WEBSOCKET_FACTORY } from './sessions/session-socket';
import { fakeWebSocketFactory } from './sessions/testing/fake-websocket';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
      ],
    }).compileComponents();
  });

  it('navigates to the four top-level pages, Sessions marked as current', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const items = [
      ...element.querySelectorAll('nav[aria-label="Main"] a[data-testid]'),
    ];
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      'Sessions',
      'Repos',
      'Usage',
      'Settings',
    ]);
    expect(items.map((item) => item.getAttribute('href'))).toEqual([
      '/',
      '/repositories',
      '/usage',
      '/settings',
    ]);
    expect(items[0].getAttribute('aria-current')).toBe('page');
    expect(items[1].hasAttribute('aria-current')).toBe(false);
  });

  it('shows how many sessions need the user on the Sessions item', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('[data-testid="nav-needs-you"]')).toBeNull();
    TestBed.inject(NeedsYouCount).count.set(3);
    await fixture.whenStable();
    expect(
      element.querySelector('[data-testid="nav-needs-you"]')?.textContent,
    ).toContain('3');
  });

  async function navLabels(configured: boolean | null): Promise<string[]> {
    const fixture = TestBed.createComponent(App);
    const http = TestBed.inject(HttpTestingController);
    // The request goes out with the first change detection (an effect).
    await fixture.whenStable();
    const request = http.expectOne('/api/desktop');
    if (configured === null) {
      request.flush(null, { status: 502, statusText: 'Bad Gateway' });
    } else {
      request.flush({
        configured,
        available: configured,
        reason: null,
        display: configured ? ':10' : null,
        chrome: null,
      });
    }
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    return [
      ...element.querySelectorAll('nav[aria-label="Main"] a[data-testid]'),
    ].map((item) => item.textContent?.trim() ?? '');
  }

  it('shows the Desktop page when the server has a desktop', async () => {
    expect(await navLabels(true)).toEqual([
      'Sessions',
      'Repos',
      'Usage',
      'Desktop',
      'Settings',
    ]);
  });

  it('leaves the Desktop page out without a desktop', async () => {
    expect(await navLabels(false)).not.toContain('Desktop');
  });

  it('asks again after a failed request when the app comes online', async () => {
    expect(await navLabels(null)).not.toContain('Desktop');
    const http = TestBed.inject(HttpTestingController);
    dispatchEvent(new Event('online'));
    http.expectOne('/api/desktop').flush({
      configured: true,
      available: true,
      reason: null,
      display: ':10',
      chrome: null,
    });
  });
});
