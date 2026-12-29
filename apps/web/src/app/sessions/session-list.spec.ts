import { flushEngines } from '../engines/testing/engines';
import { provideHttpClient } from '@angular/common/http';
import { mainAccountList } from '../accounts/testing/accounts';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { EMPTY } from 'rxjs';
import { RemoteControlApi } from '../remote-control/remote-control-api';
import { SessionList } from './session-list';
import { SESSION_LIST_KEY, saveSessionList } from './session-list-cache';
import { WEBSOCKET_FACTORY } from './session-socket';
import { FakeWebSocket, fakeWebSocketFactory } from './testing/fake-websocket';
import { sessionDirectory, sessionDto } from './testing/session-dto';

describe('SessionList', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    FakeWebSocket.instances = [];
    localStorage.removeItem(SESSION_LIST_KEY);
    await TestBed.configureTestingModule({
      imports: [SessionList],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
        // Its section has tests of its own.
        { provide: RemoteControlApi, useValue: { sessions: () => EMPTY } },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  /** A connection opened: the stores load what they may have missed. */
  const reloadedAfterOpen = (sessions: unknown[] | null) => {
    if (sessions) {
      http.expectOne('/api/sessions').flush({ sessions });
    }
    http.expectOne('/api/limits').flush({ accounts: [] });
    http.expectOne('/api/accounts').flush(mainAccountList());
  };

  const render = async () => {
    const fixture = TestBed.createComponent(SessionList);
    fixture.detectChanges();
    flushEngines(http);
    http
      .expectOne('/api/models')
      .flush({ models: [], source: 'fallback', updatedAt: null });
    http.expectOne('/api/limits').flush({
      accounts: [
        {
          accountId: 'main',
          windows: [],
          subscriptionType: null,
          updatedAt: null,
        },
      ],
    });
    http.expectOne('/api/accounts').flush(mainAccountList());
    return fixture;
  };

  it('lists sessions with status, repositories and usage, updated live', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto(),
        sessionDto({
          id: 's2',
          title: 'Older',
          updatedAt: '2025-12-01T00:00:00.000Z',
          status: 'finished',
        }),
      ],
    });
    await fixture.whenStable();

    const element = fixture.nativeElement as HTMLElement;
    expect(rows(fixture)[0]).toContain('Reply with pong');
    expect(rows(fixture)[0]).toContain('Ready');
    expect(
      element.querySelector('[data-testid="group-label"]')?.textContent,
    ).toContain('acme/app');
    expect(rows(fixture)[0]).toContain('1.5k tokens · $0.01');
    expect(rows(fixture)[1]).toContain('Finished');

    FakeWebSocket.last.open();
    reloadedAfterOpen([
      sessionDto(),
      sessionDto({
        id: 's2',
        title: 'Older',
        updatedAt: '2025-12-01T00:00:00.000Z',
        status: 'finished',
      }),
    ]);
    FakeWebSocket.last.receive({
      type: 'session.updated',
      session: sessionDto({
        id: 's2',
        title: 'Older',
        status: 'running',
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
    });
    await fixture.whenStable();
    // In progress below the ready session of the same repository.
    expect(rows(fixture)[1]).toContain('Older');
    expect(rows(fixture)[1]).toContain('Running');
  });

  it('takes changes and deletions it missed from the list after a reconnect', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({ title: 'Old title' }),
        sessionDto({ id: 's2', title: 'Deleted meanwhile' }),
      ],
    });
    FakeWebSocket.last.open();
    reloadedAfterOpen([
      sessionDto({ title: 'Old title' }),
      sessionDto({ id: 's2', title: 'Deleted meanwhile' }),
    ]);
    await fixture.whenStable();
    // Dropped; meanwhile s1 changed and s2 was deleted.
    FakeWebSocket.last.close();
    await new Promise((resolve) => setTimeout(resolve, 600));
    FakeWebSocket.last.open();
    // A frame during the reload is newer than the list.
    FakeWebSocket.last.receive({
      type: 'session.updated',
      session: sessionDto({ id: 's3', title: 'Created during the load' }),
    });
    reloadedAfterOpen([sessionDto({ title: 'New title' })]);
    await fixture.whenStable();
    const text = rows(fixture).join(' | ');
    expect(text).toContain('New title');
    expect(text).toContain('Created during the load');
    expect(text).not.toContain('Old title');
    expect(text).not.toContain('Deleted meanwhile');
  });

  it('keeps the list shown when a reload after a reconnect fails', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [sessionDto({ title: 'Shown' })],
    });
    FakeWebSocket.last.open();
    http.expectOne('/api/sessions').error(new ProgressEvent('error'));
    http.expectOne('/api/limits').flush({ accounts: [] });
    http.expectOne('/api/accounts').flush(mainAccountList());
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    expect(rows(fixture)[0]).toContain('Shown');
    expect(element.textContent).not.toContain('could not be loaded');
  });

  const rows = (fixture: { nativeElement: unknown }) =>
    [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="session"]',
      ),
    ].map((row) => row.textContent?.replace(/\s+/g, ' ').trim() ?? '');

  it("labels each session's model in its engine's terms", async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({ model: 'opus' }),
        sessionDto({
          id: 's2',
          engine: 'codex',
          model: 'gpt-5',
          updatedAt: '2025-12-01T00:00:00.000Z',
        }),
      ],
    });
    await fixture.whenStable();
    http.expectOne('/api/models?engine=codex').flush({
      models: [
        {
          value: 'gpt-5',
          label: 'GPT-5',
          description: '',
          resolvedModel: null,
        },
      ],
      source: 'codex',
      updatedAt: null,
    });
    await fixture.whenStable();
    const models = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="session-model"]',
      ),
    ].map((model) => model.textContent?.trim());
    // Claude Code alone on the server: only the other engine is named.
    expect(models).toEqual(['opus', 'Codex · GPT-5']);
  });

  it('follows the URL out of the archive (the "Sessions" tab) and drops sessions of the other list', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/?archived=1');
    const fixture = await render();
    http
      .expectOne((request) => request.params.get('archived') === 'only')
      .flush({
        sessions: [
          sessionDto({
            id: 'old',
            title: 'Old one',
            status: 'finished',
            archivedAt: '2026-01-02T00:00:00.000Z',
          }),
        ],
      });
    await fixture.whenStable();
    FakeWebSocket.last.open();
    http
      .expectOne((request) => request.params.get('archived') === 'only')
      .flush({
        sessions: [
          sessionDto({
            id: 'old',
            title: 'Old one',
            status: 'finished',
            archivedAt: '2026-01-02T00:00:00.000Z',
          }),
        ],
      });
    reloadedAfterOpen(null);
    await fixture.whenStable();
    // Unarchived elsewhere: it leaves the archive.
    FakeWebSocket.last.receive({
      type: 'session.updated',
      session: sessionDto({ id: 'old', title: 'Old one' }),
    });
    await fixture.whenStable();
    expect(rows(fixture)).toEqual([]);

    await router.navigateByUrl('/');
    http
      .expectOne((request) => !request.params.has('archived'))
      .flush({ sessions: [sessionDto()] });
    await fixture.whenStable();
    expect(rows(fixture)[0]).toContain('Reply with pong');
    // Archived elsewhere: it leaves the list.
    FakeWebSocket.last.receive({
      type: 'session.updated',
      session: sessionDto({ archivedAt: '2026-01-03T00:00:00.000Z' }),
    });
    await fixture.whenStable();
    expect(rows(fixture)).toEqual([]);
  });

  it('switches to the archive beside a session without changing the URL', async () => {
    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(SessionList);
    fixture.componentRef.setInput('pane', true);
    fixture.detectChanges();
    for (const request of http.match((req) => req.url === '/api/models')) {
      request.flush({ models: [], source: 'fallback', updatedAt: null });
    }
    flushEngines(http);
    http
      .expectOne((req) => req.url === '/api/sessions')
      .flush({ sessions: [sessionDto()] });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    (
      element.querySelector('[data-testid="show-archive"]') as HTMLElement
    ).click();
    http
      .expectOne((request) => request.params.get('archived') === 'only')
      .flush({ sessions: [] });
    await fixture.whenStable();
    expect(router.url).toBe('/');
    expect(element.textContent).toContain('No archived sessions.');
  });

  it('puts failed sessions with the ready ones, preparing and limited ones in progress', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({
          id: 'f',
          title: 'Broke',
          status: 'failed',
          waitingFor: null,
        }),
        sessionDto({
          id: 'p',
          title: 'Starting',
          status: 'preparing',
          waitingFor: null,
        }),
        sessionDto({ id: 'l', title: 'Limited', waitingFor: 'limit' }),
      ],
    });
    await fixture.whenStable();
    const cards = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="state-card"]',
      ),
    ].map((card) => [
      card.getAttribute('data-state'),
      [...card.querySelectorAll('[data-testid="title"]')].map((title) =>
        title.textContent?.trim(),
      ),
    ]);
    expect(cards).toEqual([
      ['ready', ['Broke']],
      ['progress', ['Starting', 'Limited']],
    ]);
  });

  it('shows the archive button also without sessions', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({ sessions: [] });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.textContent).toContain('No sessions yet.');
    expect(
      element.querySelector('[data-testid="show-archive"]'),
    ).not.toBeNull();
  });

  it('selects archived sessions and asks to delete the selected or all', async () => {
    await TestBed.inject(Router).navigateByUrl('/?archived=1');
    const fixture = await render();
    const archivedAt = '2026-01-02T00:00:00.000Z';
    http
      .expectOne((request) => request.params.get('archived') === 'only')
      .flush({
        sessions: ['a', 'b', 'c'].map((id) =>
          sessionDto({ id, title: id, status: 'finished', archivedAt }),
        ),
      });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const click = async (testId: string) => {
      element.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.click();
      await fixture.whenStable();
    };
    const text = (testId: string) =>
      element
        .querySelector(`[data-testid="${testId}"]`)
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();

    await click('select-sessions');
    expect(rows(fixture)).toEqual([]); // no links while selecting
    const boxes = () => [
      ...element.querySelectorAll<HTMLInputElement>(
        '[data-testid="selectable-session"] input',
      ),
    ];
    boxes()[1].click();
    await fixture.whenStable();
    expect(text('delete-selected')).toContain('Delete 1 selected');
    await click('select-all');
    expect(boxes().every((box) => box.checked)).toBe(true);
    // Deleted elsewhere: not selected any more.
    FakeWebSocket.last.receive({ type: 'session.deleted', sessionId: 'a' });
    await fixture.whenStable();
    expect(text('delete-selected')).toContain('Delete 2 selected');
    await click('delete-selected');
    for (const id of ['b', 'c']) {
      http.expectOne(`/api/sessions/${id}/deletion`);
    }
    await click('leave-selection');
    expect(rows(fixture)).toHaveLength(2);
    await click('delete-all');
    for (const id of ['b', 'c']) {
      expect(
        http
          .match(`/api/sessions/${id}/deletion`)
          .filter((request) => !request.cancelled),
      ).toHaveLength(1);
    }
  });

  it('opens the archive from the end of the list and goes back', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({ sessions: [sessionDto()] });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const router = TestBed.inject(Router);
    (
      element.querySelector('[data-testid="show-archive"]') as HTMLElement
    ).click();
    await fixture.whenStable();
    http
      .expectOne((request) => request.params.get('archived') === 'only')
      .flush({
        sessions: [
          sessionDto({
            id: 's2',
            title: 'Old one',
            status: 'finished',
            archivedAt: '2026-01-02T00:00:00.000Z',
          }),
        ],
      });
    await fixture.whenStable();
    expect(router.url).toBe('/?archived=1');
    expect(rows(fixture)).toHaveLength(1);
    expect(rows(fixture)[0]).toContain('Old one');
    expect(
      element.querySelector('[data-testid="archive-header"]'),
    ).not.toBeNull();
    expect(element.querySelector('[data-testid="show-archive"]')).toBeNull();

    (
      element.querySelector('[data-testid="leave-archive"]') as HTMLElement
    ).click();
    await fixture.whenStable();
    http
      .expectOne((request) => !request.params.has('archived'))
      .flush({ sessions: [sessionDto()] });
    await fixture.whenStable();
    expect(router.url).toBe('/');
    expect(rows(fixture)[0]).toContain('Reply with pong');
  });

  it('shows the last known list, marked as stale, when offline', async () => {
    saveSessionList(
      [sessionDto({ title: 'Known before' })],
      localStorage,
      new Date('2026-03-01T10:00:00Z'),
    );
    const fixture = await render();
    http.expectOne('/api/sessions').error(new ProgressEvent('error'));
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    expect(
      element.querySelector('[data-testid="stale-list"]')?.textContent,
    ).toContain('Offline: the sessions as of');
    expect(rows(fixture)[0]).toContain('Known before');

    // Back online: the real list replaces it, with a frame during the
    // load on top.
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive({
      type: 'session.updated',
      session: sessionDto({ id: 's9', title: 'Started meanwhile' }),
    });
    reloadedAfterOpen([sessionDto({ title: 'Current' })]);
    await fixture.whenStable();
    expect(element.querySelector('[data-testid="stale-list"]')).toBeNull();
    expect(rows(fixture).join(' | ')).toContain('Current');
    expect(rows(fixture).join(' | ')).toContain('Started meanwhile');
    expect(localStorage.getItem(SESSION_LIST_KEY)).toContain('Current');
  });

  it('sends older "new session" and share links on to /new', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/?share=abc');
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(SessionList);
    fixture.detectChanges();
    expect(navigate).toHaveBeenCalledWith(['/new'], {
      queryParams: { share: 'abc' },
      replaceUrl: true,
    });
    http.expectOne('/api/limits');
    http.expectOne('/api/accounts');
    http.expectOne('/api/engines');
  });

  it('marks the session open beside the list as the current page', async () => {
    const fixture = TestBed.createComponent(SessionList);
    fixture.componentRef.setInput('pane', true);
    fixture.componentRef.setInput('activeId', 's2');
    fixture.detectChanges();
    for (const request of http.match((req) => req.url === '/api/models')) {
      request.flush({ models: [], source: 'fallback', updatedAt: null });
    }
    flushEngines(http);
    http
      .expectOne((req) => req.url === '/api/sessions')
      .flush({
        sessions: [
          sessionDto({ id: 's1', title: 'One', waitingFor: 'message' }),
          sessionDto({ id: 's2', title: 'Two', waitingFor: 'message' }),
        ],
      });
    await fixture.whenStable();
    const rows = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="session"]',
      ),
    ];
    expect(rows.map((row) => row.getAttribute('aria-current'))).toEqual([
      null,
      'page',
    ]);
    expect(rows[1].classList).toContain('bg-secondary-container');
    expect(rows[0].classList).not.toContain('bg-secondary-container');
  });

  it('groups the sessions by main repository, ready above in progress, newest first', async () => {
    const repo = (fullName: string, role: 'main' | 'additional' = 'main') =>
      sessionDirectory({
        role,
        repository: { id: fullName, fullName, local: false, github: false },
      });
    const at = (minute: number) =>
      `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({ id: 'a1', title: 'App idle', updatedAt: at(10) }),
        sessionDto({
          id: 'a2',
          title: 'App ask',
          waitingFor: 'permission',
          pendingRequests: { kind: 'question', count: 1, questions: 2 },
          updatedAt: at(20),
        }),
        sessionDto({
          id: 'a3',
          title: 'App busy',
          status: 'running',
          waitingFor: null,
          updatedAt: at(50),
        }),
        sessionDto({
          id: 'a4',
          title: 'App background',
          waitingFor: 'background',
          updatedAt: at(5),
        }),
        sessionDto({
          id: 'a5',
          title: 'App done',
          status: 'finished',
          waitingFor: null,
          updatedAt: at(1),
        }),
        sessionDto({
          id: 'l1',
          title: 'Lib with app',
          directories: [
            repo('acme/lib'),
            // A further clone of the main repository (add_branch).
            { ...repo('acme/lib', 'additional'), path: '/work/acme/lib-2' },
            repo('acme/app', 'additional'),
            { ...repo('acme/app', 'additional'), path: '/work/acme/app-2' },
          ],
          updatedAt: at(55),
        }),
        sessionDto({
          id: 'x1',
          title: 'Notes',
          directories: [
            sessionDirectory({ kind: 'scratch', repository: null }),
          ],
          updatedAt: at(30),
        }),
      ],
    });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const groups = [
      ...element.querySelectorAll('[data-testid="repository-group"]'),
    ].map((group) => ({
      label: group
        .querySelector('[data-testid="group-label"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
      states: [...group.querySelectorAll('[data-testid="state-card"]')].map(
        (nav) => ({
          state: nav.getAttribute('data-state'),
          titles: [...nav.querySelectorAll('[data-testid="title"]')].map(
            (title) => title.textContent?.trim(),
          ),
        }),
      ),
    }));
    expect(groups).toEqual([
      {
        label: 'acme/lib, 1 session',
        states: [{ state: 'ready', titles: ['Lib with app'] }],
      },
      {
        label: 'acme/app, 5 sessions',
        states: [
          { state: 'ready', titles: ['App ask', 'App idle', 'App done'] },
          { state: 'progress', titles: ['App busy', 'App background'] },
        ],
      },
      {
        label: 'Scratch, 1 session',
        states: [{ state: 'ready', titles: ['Notes'] }],
      },
    ]);
    // The main repository names the group; the row names only the others,
    // further clones of it counted.
    expect(rows(fixture)[0]).toContain('+ 1 clone + acme/app ×2');
    expect(rows(fixture)[1]).not.toContain('acme/app');
    // What the session needs, not only that it needs the user.
    expect(rows(fixture)[1]).toContain('2 questions');
  });

  it('does not count the clone left in use as a further one when the working directory was removed', async () => {
    const main = sessionDirectory({ state: 'removed' });
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({
          id: 'k1',
          directories: [
            main,
            {
              ...main,
              role: 'additional',
              path: `${main.path}-2`,
              state: 'ready',
            },
          ],
        }),
      ],
    });
    await fixture.whenStable();
    expect(rows(fixture)[0]).not.toContain('clone');
    expect(rows(fixture)[0]).not.toContain('+ ');
  });

  it('keeps folders of the same name apart', async () => {
    const folder = (path: string) =>
      sessionDirectory({ kind: 'directory', path, repository: null });
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({ id: 'a', directories: [folder('/work/a/notes')] }),
        sessionDto({ id: 'b', directories: [folder('/work/b/notes')] }),
      ],
    });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    expect(
      element.querySelectorAll('[data-testid="repository-group"]'),
    ).toHaveLength(2);
  });

  it('highlights what waits for the user and mutes what runs by itself', async () => {
    const fixture = await render();
    http.expectOne('/api/sessions').flush({
      sessions: [
        sessionDto({ id: 's1', title: 'Idle', waitingFor: 'message' }),
        sessionDto({ id: 's2', title: 'Ask', waitingFor: 'permission' }),
        sessionDto({
          id: 's3',
          title: 'Busy',
          status: 'running',
          waitingFor: null,
        }),
        sessionDto({
          id: 's4',
          title: 'CI',
          waitingFor: 'background',
          waitingReason: 'CI of #12',
        }),
      ],
    });
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const state = (title: string) => {
      const row = [...element.querySelectorAll('[data-testid="session"]')].find(
        (candidate) =>
          candidate
            .querySelector('[data-testid="title"]')
            ?.textContent?.trim() === title,
      );
      const status = row?.querySelector('[data-testid="session-status"]');
      const dot = row?.querySelector('app-status-dot');
      return {
        classes: [...(status?.classList ?? [])],
        text: status?.textContent?.trim(),
        dot: [...(dot?.classList ?? [])].filter((name) =>
          name.startsWith('dot-'),
        ),
      };
    };
    expect(state('Idle')).toEqual({
      classes: ['badge', 'tone-ready'],
      text: 'Ready',
      dot: ['dot-idle'],
    });
    expect(state('Ask').classes).toEqual(['badge', 'tone-attention']);
    expect(state('Ask').dot).toEqual(['dot-attention']);
    expect(state('Busy')).toEqual({
      classes: ['state'],
      text: 'Running',
      dot: ['dot-running'],
    });
    // What it waits for, as muted text.
    expect(state('CI')).toEqual({
      classes: ['state'],
      text: 'CI of #12',
      dot: ['dot-running'],
    });
  });
});
