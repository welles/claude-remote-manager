import { TestBed } from '@angular/core/testing';
import type {
  BackgroundTaskDto,
  PullRequestDto,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { SessionStrip, type DetailSection } from './session-strip';
import { pullRequestDto as pull } from './testing/pull-request';
import { sessionDto } from './testing/session-dto';

const task = (id: string, ambient = false): BackgroundTaskDto => ({
  id,
  type: 'local_bash',
  description: id,
  agentType: null,
  ambient,
  parentId: null,
  since: new Date().toISOString(),
});

describe('SessionStrip background tasks', () => {
  const render = async (session: SessionDto) => {
    const fixture = TestBed.createComponent(SessionStrip);
    fixture.componentRef.setInput('session', session);
    const opened: (DetailSection | 'dock')[] = [];
    fixture.componentInstance.opened.subscribe((section) =>
      opened.push(section),
    );
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const chip = () =>
      element.querySelector<HTMLButtonElement>(
        '[data-testid="strip-background"]',
      );
    const state = () =>
      element.querySelector<HTMLButtonElement>('[data-testid="strip-state"]');
    return { opened, chip, state };
  };

  it('shows the tasks of a running turn in a chip', async () => {
    const { opened, chip } = await render(
      sessionDto({
        status: 'running',
        waitingFor: null,
        runningTasks: [task('a'), task('b')],
      }),
    );
    expect(chip()?.textContent).toContain('2 background tasks');
    chip()?.click();
    expect(opened).toEqual(['background']);
  });

  it('names watchers as such', async () => {
    const { chip } = await render(
      sessionDto({ runningTasks: [task('w', true)] }),
    );
    expect(chip()?.textContent).toContain('1 watcher');
  });

  it('leads the state chip to the tasks it already names', async () => {
    const { opened, chip, state } = await render(
      sessionDto({
        waitingFor: 'background',
        backgroundTasks: 1,
        runningTasks: [task('a')],
      }),
    );
    expect(chip()).toBeNull();
    expect(state()?.textContent).toContain('1 background task');
    state()?.click();
    expect(opened).toEqual(['background']);
  });

  it('still hints at watchers next to the named tasks', async () => {
    const { chip } = await render(
      sessionDto({
        waitingFor: 'background',
        backgroundTasks: 1,
        runningTasks: [task('a'), task('w', true)],
      }),
    );
    expect(chip()?.textContent).toContain('1 watcher');
  });
});

describe('SessionStrip merge conflicts', () => {
  const conflictMarker = async (overrides: Partial<PullRequestDto>) => {
    const fixture = TestBed.createComponent(SessionStrip);
    fixture.componentRef.setInput(
      'session',
      sessionDto({ pullRequests: [pull(overrides)] }),
    );
    await fixture.whenStable();
    return (
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="strip-pr-conflict"]')
        ?.textContent?.trim() ?? null
    );
  };

  it('marks an open pull request with merge conflicts', async () => {
    expect(await conflictMarker({ mergeConflict: true })).toBe('· conflicts');
  });

  it('shows no conflicts when there are none, unknown ones or for a closed pull request', async () => {
    expect(await conflictMarker({ mergeConflict: false })).toBeNull();
    expect(await conflictMarker({ mergeConflict: null })).toBeNull();
    expect(
      await conflictMarker({ mergeConflict: true, state: 'closed' }),
    ).toBeNull();
  });
});
