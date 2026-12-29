import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RemoteControlSettingsCard } from './remote-control-settings';
import { RemoteSessions } from './remote-sessions';
import { flushRemoteSessions, remoteSession } from './testing/remote-session';

describe('Remote Control in the lists and settings', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const list = async (
    ...response: Parameters<typeof flushRemoteSessions>[1][]
  ) => {
    const fixture = TestBed.createComponent(RemoteSessions);
    fixture.detectChanges();
    flushRemoteSessions(http, response[0]);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  };

  it('shows nothing while it is off', async () => {
    expect((await list()).textContent?.trim()).toBe('');
  });

  it('lists the sessions with their state and what they wait for', async () => {
    const element = await list({
      enabled: true,
      sessions: [
        remoteSession(),
        remoteSession({
          id: 'cse_2',
          state: 'needs-you',
          pendingAction: 'Create hello.txt',
        }),
      ],
      problems: [],
    });
    const rows = [
      ...element.querySelectorAll<HTMLAnchorElement>(
        '[data-testid="remote-session"]',
      ),
    ];
    expect(rows[0].textContent).toContain('Game server');
    expect(rows[0].textContent).toContain('Ready');
    expect(rows[0].textContent).toContain('Waits for the next step');
    expect(rows[0].getAttribute('href')).toBe('/remote/main/cse_01Fake');
    expect(rows[1].textContent).toContain('Needs approval');
    expect(rows[1].textContent).toContain('Create hello.txt');
  });

  it('names accounts that could not be read', async () => {
    const element = await list({
      enabled: true,
      sessions: [],
      problems: [
        {
          accountId: 'main',
          accountName: 'Work',
          problem: 'login',
          message: 'The login has expired.',
        },
      ],
    });
    expect(
      element.querySelector('[data-testid="remote-problem"]')?.textContent,
    ).toContain('Work: The login has expired.');
  });

  it('switches it on, and back when that fails', async () => {
    const fixture = TestBed.createComponent(RemoteControlSettingsCard);
    fixture.detectChanges();
    http.expectOne('/api/remote-control/settings').flush({ enabled: false });
    await fixture.whenStable();
    const toggle = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '[data-testid="remote-control-toggle"] button',
      );
    const answer = (body: unknown, options = {}) => {
      const request = http.expectOne({
        method: 'PATCH',
        url: '/api/remote-control/settings',
      });
      expect(request.request.body).toEqual({ enabled: true });
      request.flush(body as object, options);
    };
    toggle()?.click();
    answer({ message: 'No' }, { status: 500, statusText: 'Error' });
    await fixture.whenStable();
    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
    toggle()?.click();
    answer({ enabled: true });
    await fixture.whenStable();
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
  });
});
