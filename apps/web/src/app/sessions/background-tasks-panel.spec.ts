import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { BackgroundTaskDto } from '@claude-remote-manager/shared-types';
import {
  BackgroundTasksPanel,
  STOP_RETRY_MS,
  backgroundTaskKind,
} from './background-tasks-panel';

const task = (overrides: Partial<BackgroundTaskDto>): BackgroundTaskDto => ({
  id: 't1',
  type: 'local_bash',
  description: 'npm test',
  agentType: null,
  ambient: false,
  parentId: null,
  since: new Date().toISOString(),
  ...overrides,
});

describe('BackgroundTasksPanel', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('names the kinds of tasks', () => {
    expect(
      backgroundTaskKind(task({ type: 'local_agent', agentType: 'Explore' })),
    ).toBe('Agent · Explore');
    expect(backgroundTaskKind(task({ type: 'local_bash' }))).toBe('Command');
    expect(backgroundTaskKind(task({ type: 'local_workflow' }))).toBe(
      'Workflow',
    );
    expect(backgroundTaskKind(task({ type: 'monitor_mcp' }))).toBe('Monitor');
    expect(backgroundTaskKind(task({ type: 'dream' }))).toBe('dream');
  });

  it('lists the tasks and stops one after asking', async () => {
    const fixture = TestBed.createComponent(BackgroundTasksPanel);
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('tasks', [
      task({ id: 'a/1', type: 'local_agent', description: 'Search' }),
      task({ id: 'w', description: 'Watch', ambient: true }),
    ]);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const rows = element.querySelectorAll('[data-testid="background-task"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Search');
    // One line each; the kind shows on hover and when tapped.
    expect(rows[1].textContent).not.toContain('watcher');
    const toggle = rows[1].querySelector(
      '[data-testid="background-task-toggle"]',
    ) as HTMLButtonElement;
    expect(toggle.title).toContain('Watch');
    expect(toggle.title).toContain('watcher');
    expect(toggle.getAttribute('aria-label')).toContain(
      'Watch, Command · watcher',
    );
    const line = () =>
      rows[1].querySelector('[data-testid="background-task-line"]');
    const full = () =>
      rows[1].querySelector('[data-testid="background-task-text"]');
    expect(line()?.classList.contains('truncate')).toBe(true);
    expect(full()).toBeNull();
    toggle.click();
    await fixture.whenStable();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      rows[1].querySelector('[data-testid="background-task-details"]')
        ?.textContent,
    ).toContain('Command · watcher · since');
    // The full text sits outside the button, so it can be selected.
    expect(line()).toBeNull();
    expect(full()?.textContent?.trim()).toBe('Watch');
    expect(toggle.contains(full())).toBe(false);
    toggle.click();
    await fixture.whenStable();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(full()).toBeNull();

    (
      rows[0].querySelector(
        '[data-testid="background-task-stop"]',
      ) as HTMLButtonElement
    ).click();
    await fixture.whenStable();
    // Nothing is stopped before the user confirms.
    http.expectNone(() => true);
    const dialog = element.querySelector(
      '[data-testid="stop-task-dialog"]',
    ) as HTMLElement;
    expect(dialog.textContent).toContain('Search');

    (
      dialog.querySelector(
        '[data-testid="stop-task-confirm"]',
      ) as HTMLButtonElement
    ).click();
    await fixture.whenStable();
    const request = http.expectOne(
      '/api/sessions/s1/background-tasks/a%2F1/stop',
    );
    expect(request.request.method).toBe('POST');
    vi.useFakeTimers();
    request.flush(null, { status: 204, statusText: 'No Content' });
    fixture.detectChanges();
    expect(
      (
        rows[0].querySelector(
          '[data-testid="background-task-stop"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Still running a while later: it can be stopped again.
    vi.advanceTimersByTime(STOP_RETRY_MS);
    vi.useRealTimers();
    fixture.detectChanges();
    expect(
      (
        rows[0].querySelector(
          '[data-testid="background-task-stop"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it('lets a task be stopped again after a failure, quietly when it ended', async () => {
    const fixture = TestBed.createComponent(BackgroundTasksPanel);
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('tasks', [task({ id: 'x' })]);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const stopButton = () =>
      element.querySelector(
        '[data-testid="background-task-stop"]',
      ) as HTMLButtonElement;
    const confirm = async () => {
      stopButton().click();
      await fixture.whenStable();
      (
        element.querySelector(
          '[data-testid="stop-task-confirm"]',
        ) as HTMLButtonElement
      ).click();
      await fixture.whenStable();
    };

    await confirm();
    http
      .expectOne('/api/sessions/s1/background-tasks/x/stop')
      .flush(
        { message: 'The task could not be stopped' },
        { status: 409, statusText: 'Conflict' },
      );
    await fixture.whenStable();
    expect(stopButton().disabled).toBe(false);

    await confirm();
    http
      .expectOne('/api/sessions/s1/background-tasks/x/stop')
      .flush(null, { status: 404, statusText: 'Not Found' });
    await fixture.whenStable();
    expect(stopButton().disabled).toBe(false);
  });

  it('closes the question when the task ends meanwhile', async () => {
    const fixture = TestBed.createComponent(BackgroundTasksPanel);
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('tasks', [task({ id: 'x' })]);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    (
      element.querySelector(
        '[data-testid="background-task-stop"]',
      ) as HTMLButtonElement
    ).click();
    await fixture.whenStable();
    const dialog = element.querySelector(
      '[data-testid="stop-task-dialog"]',
    ) as HTMLDialogElement;
    expect(dialog.open || dialog.hasAttribute('open')).toBe(true);

    fixture.componentRef.setInput('tasks', []);
    await fixture.whenStable();
    expect(dialog.open || dialog.hasAttribute('open')).toBe(false);
  });
});
