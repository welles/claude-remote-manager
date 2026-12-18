import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { GitHubLoginDto } from '@claude-remote-manager/shared-types';
import { vi } from 'vitest';
import { words } from '../testing/text';
import { GitHubLoginFlow, LOGIN_POLL_MS } from './github-login-flow';

const login = (overrides: Partial<GitHubLoginDto> = {}): GitHubLoginDto => ({
  status: 'idle',
  url: null,
  userCode: null,
  error: null,
  ...overrides,
});

const waiting = login({
  status: 'waiting',
  url: 'https://github.com/login/device',
  userCode: 'AB12-CD34',
});

describe('GitHubLoginFlow', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    vi.useFakeTimers();
    await TestBed.configureTestingModule({
      imports: [GitHubLoginFlow],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    vi.useRealTimers();
  });

  const render = (initial: GitHubLoginDto = login()) => {
    const fixture = TestBed.createComponent(GitHubLoginFlow);
    fixture.componentRef.setInput('prominent', true);
    let loggedIn = 0;
    fixture.componentInstance.loggedIn.subscribe(() => loggedIn++);
    fixture.detectChanges();
    http.expectOne('/api/github/login').flush(initial);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const all = (testId: string) =>
      [...element.querySelectorAll(`[data-testid="${testId}"]`)].map((node) =>
        words(node),
      );
    const click = (testId: string) => {
      (
        element.querySelector(`[data-testid="${testId}"]`) as HTMLElement
      ).click();
      fixture.detectChanges();
    };
    return { fixture, all, click, loggedIn: () => loggedIn };
  };

  it('starts a login, shows the code and reports the end', () => {
    const { fixture, all, click, loggedIn } = render();
    expect(all('github-login-start')).toEqual(['Log in to GitHub']);
    click('github-login-start');
    const start = http.expectOne('/api/github/login');
    expect(start.request.method).toBe('POST');
    start.flush(login({ status: 'starting' }));
    fixture.detectChanges();
    expect(all('github-login-starting')).toEqual(['Starting the login …']);

    vi.advanceTimersByTime(LOGIN_POLL_MS);
    http.expectOne('/api/github/login').flush(waiting);
    fixture.detectChanges();
    expect(all('github-login-code')).toEqual(['AB12-CD34']);
    const page = fixture.nativeElement.querySelector(
      '[data-testid="github-login-url"]',
    ) as HTMLAnchorElement;
    expect(page.href).toBe('https://github.com/login/device');

    vi.advanceTimersByTime(LOGIN_POLL_MS);
    http.expectOne('/api/github/login').flush(login({ status: 'done' }));
    fixture.detectChanges();
    expect(all('github-login-done')[0]).toContain('Logged in');
    expect(loggedIn()).toBe(1);
    // No more polling.
    vi.advanceTimersByTime(LOGIN_POLL_MS * 3);
  });

  it('picks up a running login and can cancel it', () => {
    const { fixture, all, click } = render(waiting);
    expect(all('github-login-code')).toEqual(['AB12-CD34']);
    click('github-login-cancel');
    const cancel = http.expectOne('/api/github/login');
    expect(cancel.request.method).toBe('DELETE');
    cancel.flush(login());
    fixture.detectChanges();
    expect(all('github-login-code')).toEqual([]);
    expect(all('github-login-start')).toEqual(['Log in to GitHub']);
    vi.advanceTimersByTime(LOGIN_POLL_MS * 3);
  });

  it('can cancel while the login starts', () => {
    const { fixture, all, click } = render(login({ status: 'starting' }));
    expect(all('github-login-starting')).toEqual(['Starting the login …']);
    click('github-login-cancel');
    http
      .expectOne({ method: 'DELETE', url: '/api/github/login' })
      .flush(login());
    fixture.detectChanges();
    expect(all('github-login-start')).toEqual(['Log in to GitHub']);
    // The poll planned before the cancel does not run.
    vi.advanceTimersByTime(LOGIN_POLL_MS * 3);
  });

  it('stops polling when the page is left', () => {
    const { fixture } = render(waiting);
    vi.advanceTimersByTime(LOGIN_POLL_MS);
    const poll = http.expectOne('/api/github/login');
    fixture.destroy();
    // The poll on its way is dropped, and none follows.
    expect(poll.cancelled).toBe(true);
    vi.advanceTimersByTime(LOGIN_POLL_MS * 3);
  });

  it("shows gh's error", () => {
    const { fixture, all, click, loggedIn } = render();
    click('github-login-start');
    http
      .expectOne('/api/github/login')
      .flush(login({ status: 'failed', error: 'authentication denied' }));
    fixture.detectChanges();
    expect(all('github-login-error')).toEqual([
      'The login failed: authentication denied',
    ]);
    expect(loggedIn()).toBe(0);
  });

  it('does not show the result of an earlier login', () => {
    const { all } = render(login({ status: 'done' }));
    expect(all('github-login-done')).toEqual([]);
    expect(all('github-login-start')).toEqual(['Log in to GitHub']);
  });
});
