import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { BackgroundTaskDto } from '@claude-remote-manager/shared-types';
import {
  BackgroundTasksPanel,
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
    expect(rows[1].textContent).toContain('watcher');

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
    request.flush(null, { status: 204, statusText: 'No Content' });
    await fixture.whenStable();
    expect(
      (
        rows[0].querySelector(
          '[data-testid="background-task-stop"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});
