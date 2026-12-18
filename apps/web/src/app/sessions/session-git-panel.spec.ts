import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type {
  PullRequestDto,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { words } from '../testing/text';
import { Toasts } from '../ui/toasts';
import { SessionGitPanel } from './session-git-panel';
import { pullRequestDto as pull } from './testing/pull-request';
import { sessionDto } from './testing/session-dto';

const githubSession = (overrides: Partial<SessionDto> = {}) => {
  const base = sessionDto();
  return sessionDto({
    directories: [
      {
        ...base.directories[0],
        repository: {
          id: 'r1',
          fullName: 'acme/app',
          local: false,
          github: true,
        },
      },
      {
        ...base.directories[0],
        role: 'additional',
        path: '/workspace/sessions/x/local/tool',
        repository: {
          id: 'r2',
          fullName: 'local/tool',
          local: true,
          github: false,
        },
      },
    ],
    ...overrides,
  });
};

describe('SessionGitPanel', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SessionGitPanel],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const render = async (session: SessionDto) => {
    const fixture = TestBed.createComponent(SessionGitPanel);
    fixture.componentRef.setInput('session', session);
    fixture.detectChanges();
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const all = (testId: string) =>
      [...element.querySelectorAll(`[data-testid="${testId}"]`)].map((node) =>
        words(node),
      );
    const click = async (testId: string) => {
      (
        element.querySelector(`[data-testid="${testId}"]`) as HTMLElement
      ).click();
      fixture.detectChanges();
      await fixture.whenStable();
    };
    return { fixture, element, all, click };
  };

  it('offers push and pull requests for repositories with a remote and lists the pull requests', async () => {
    const { all, element } = await render(
      githubSession({
        pullRequests: [
          pull(),
          pull({
            id: 2,
            number: 3,
            title: 'Old',
            state: 'merged',
            createdBy: 'user',
          }),
        ],
      }),
    );
    expect(all('git-clone')).toHaveLength(1);
    expect(all('push')).toEqual(['Push']);
    expect(all('create-pr')).toEqual(['Create PR']);
    const pulls = all('pull-request');
    expect(pulls[0]).toMatch(
      /^Open #7 Fix login by Claude Autofix Automerge Review loop/,
    );
    expect(pulls[1]).toBe('Merged #3 Old');
    expect(
      element.querySelector('[data-testid="pull-request-state"]')?.className,
    ).toContain('tone-open');
    // The automation is offered for open pull requests only.
    expect(all('pr-automation')).toHaveLength(1);
  });

  it('marks an open draft pull request grey, like GitHub', async () => {
    const { all, element } = await render(
      githubSession({ pullRequests: [pull({ draft: true })] }),
    );
    expect(all('pull-request-state')).toEqual(['Draft']);
    const state = element.querySelector('[data-testid="pull-request-state"]');
    expect(state?.classList).toContain('tone-draft');
    expect(state?.classList).not.toContain('tone-open');
  });

  it('marks an open pull request with merge conflicts', async () => {
    const { all, element } = await render(
      githubSession({
        pullRequests: [
          pull({ mergeConflict: true }),
          pull({ id: 2, number: 2, mergeConflict: false }),
          pull({ id: 3, number: 3, mergeConflict: null }),
        ],
      }),
    );
    expect(all('pull-request-conflict')).toEqual(['Conflicts']);
    const badge = element.querySelector(
      '[data-testid="pull-request-conflict"]',
    );
    expect(badge?.classList).toContain('tone-error');
    expect(badge?.getAttribute('title')).toContain('Merge conflicts with main');
  });

  it('shows that an open pull request is in the merge queue, with its place', async () => {
    const { all, element } = await render(
      githubSession({
        pullRequests: [
          pull({
            mergeQueue: {
              since: '2026-01-01T11:00:00.000Z',
              position: 2,
              state: 'AWAITING_CHECKS',
            },
          }),
        ],
      }),
    );
    expect(all('pull-request-queue')).toEqual(['In queue #2']);
    expect(
      element
        .querySelector('[data-testid="pull-request-queue"]')
        ?.getAttribute('title'),
    ).toContain('In the merge queue of main');
  });

  it('shows the checks of an open pull request, folded into one line', async () => {
    const { element, all, click } = await render(
      githubSession({
        pullRequests: [
          pull({
            checks: {
              headSha: 'a'.repeat(40),
              readAt: '2026-01-01T10:00:00.000Z',
              checks: [
                {
                  name: 'test',
                  state: 'failure',
                  url: 'https://github.com/acme/app/runs/1',
                },
                { name: 'lint', state: 'pending', url: null },
                { name: 'build', state: 'success', url: null },
                { name: 'review', state: 'neutral', url: null },
              ],
            },
          }),
          pull({
            id: 2,
            number: 8,
            checks: {
              headSha: 'b'.repeat(40),
              readAt: '2026-01-01T10:00:00.000Z',
              checks: [],
            },
          }),
          pull({ id: 3, number: 9 }),
        ],
      }),
    );
    expect(all('pr-checks-summary')).toEqual([
      'Checks: 1 failed, 1 running, 2 passed',
      'No checks reported',
    ]);
    const summary = element.querySelector(
      '[data-testid="pr-checks-summary"]',
    ) as HTMLElement;
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(all('pr-check')).toEqual([]);
    await click('pr-checks-summary');
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(all('pr-check')).toEqual([
      'test failed',
      'lint running',
      'build passed',
      'review neutral',
    ]);
    const link = element.querySelector(
      '[data-testid="pr-check"] a',
    ) as HTMLAnchorElement;
    expect(link.href).toBe('https://github.com/acme/app/runs/1');
  });

  it('shows the CI of the merge commit autoclose waits for after a merge', async () => {
    const merge = 'c'.repeat(40);
    const { all } = await render(
      githubSession({
        pullRequests: [
          pull({
            state: 'merged',
            mergeCi: { commit: merge, state: 'waiting' },
            checks: {
              headSha: merge,
              readAt: '2026-01-01T10:00:00.000Z',
              checks: [
                { name: 'deploy', state: 'pending', url: null },
                { name: 'build', state: 'success', url: null },
              ],
            },
          }),
          // Not read yet: still the head commit's checks.
          pull({
            id: 2,
            number: 8,
            state: 'merged',
            mergeCi: { commit: 'd'.repeat(40), state: 'waiting' },
            checks: {
              headSha: 'b'.repeat(40),
              readAt: '2026-01-01T10:00:00.000Z',
              checks: [{ name: 'build', state: 'success', url: null }],
            },
          }),
          // Not watched by autoclose.
          pull({
            id: 3,
            number: 9,
            state: 'merged',
            checks: {
              headSha: 'e'.repeat(40),
              readAt: '2026-01-01T10:00:00.000Z',
              checks: [{ name: 'build', state: 'success', url: null }],
            },
          }),
        ],
      }),
    );
    expect(all('pr-checks-summary')).toEqual([
      'CI of the merge (ccccccc), autoclose waits: 1 running, 1 passed',
    ]);
    expect(all('merge-ci-state')).toEqual([
      'CI of the merge (ddddddd): waiting for checks',
    ]);
  });

  it('leads the checks of the merge commit with what autoclose decided', async () => {
    const merge = 'c'.repeat(40);
    const checks = (
      list: NonNullable<PullRequestDto['checks']>['checks'],
    ): PullRequestDto['checks'] => ({
      headSha: merge,
      readAt: '2026-01-01T10:00:00.000Z',
      checks: list,
    });
    const { all } = await render(
      githubSession({
        pullRequests: [
          pull({
            state: 'merged',
            mergeCi: { commit: merge, state: 'failed' },
            checks: checks([
              { name: 'deploy', state: 'failure', url: null },
              { name: 'build', state: 'success', url: null },
            ]),
          }),
          // Unreadable after a first read: no longer waited for.
          pull({
            id: 2,
            number: 8,
            state: 'merged',
            mergeCi: { commit: merge, state: 'none' },
            checks: checks([{ name: 'deploy', state: 'pending', url: null }]),
          }),
          // Read before any check showed up.
          pull({
            id: 3,
            number: 9,
            state: 'merged',
            mergeCi: { commit: merge, state: 'waiting' },
            checks: checks([]),
          }),
          pull({
            id: 4,
            number: 10,
            state: 'merged',
            mergeCi: { commit: merge, state: 'none' },
          }),
          pull({
            id: 5,
            number: 11,
            state: 'merged',
            mergeCi: { commit: merge, state: 'passed' },
          }),
        ],
      }),
    );
    expect(all('pr-checks-summary')).toEqual([
      'CI of the merge (ccccccc) failed: 1 failed, 1 passed',
      'CI of the merge (ccccccc), autoclose no longer waits: 1 running',
    ]);
    expect(all('merge-ci-state')).toEqual([
      'CI of the merge (ccccccc): waiting for checks',
      'CI of the merge (ccccccc): no checks',
      'CI of the merge (ccccccc) passed',
    ]);
  });

  describe('PR automation', () => {
    const automation = (
      overrides: Partial<PullRequestDto['automation']> = {},
    ): PullRequestDto['automation'] => ({
      ...pull().automation,
      ...overrides,
    });

    it('switches autofix, without attempts or a limit', async () => {
      const { element, all } = await render(
        githubSession({ pullRequests: [pull()] }),
      );
      expect(all('autofix-attempts')).toEqual([]);
      expect(all('autofix-limit-up')).toEqual([]);
      (
        element.querySelector('[data-testid="autofix-toggle"]') as HTMLElement
      ).click();
      const toggle = http.expectOne({
        method: 'PATCH',
        url: '/api/sessions/s1/pull-requests/1/automation',
      });
      expect(toggle.request.body).toEqual({ autofix: true });
      toggle.flush(githubSession());
    });

    it('shows a running run with what triggered it, and stops it', async () => {
      const { all, click } = await render(
        githubSession({
          pullRequests: [
            pull({
              automation: automation({
                autofix: true,
                running: true,
                lastTrigger: 'ci',
                lastRunAt: '2026-01-01T10:00:00.000Z',
              }),
            }),
          ],
        }),
      );
      expect(all('autofix-running')).toEqual([
        'Autofix running · failed checks',
      ]);
      await click('autofix-stop');
      http
        .expectOne({ method: 'POST', url: '/api/sessions/s1/autofix/stop' })
        .flush(githubSession());
    });

    it('switches automerge and shows what it waits for', async () => {
      const merging = (
        state: Partial<PullRequestDto['automation']['automerge']>,
      ) =>
        githubSession({
          pullRequests: [
            pull({
              automation: automation({
                autofix: true,
                automerge: { ...pull().automation.automerge, ...state },
              }),
            }),
          ],
        });
      const { fixture, element, all } = await render(
        githubSession({ pullRequests: [pull()] }),
      );
      expect(all('automerge-waiting')).toEqual([]);
      (
        element.querySelector('[data-testid="automerge-toggle"]') as HTMLElement
      ).click();
      const toggle = http.expectOne({
        method: 'PATCH',
        url: '/api/sessions/s1/pull-requests/1/automation',
      });
      expect(toggle.request.body).toEqual({ automerge: true });
      toggle.flush(merging({ enabled: true }));

      const show = (session: SessionDto) => {
        fixture.componentRef.setInput('session', session);
        fixture.detectChanges();
      };
      show(merging({ enabled: true }));
      // No explanation, only where it stands.
      expect(all('automerge-waiting')).toEqual([]);
      show(merging({ enabled: true, waiting: '2 unresolved review threads' }));
      expect(all('automerge-waiting')).toEqual([
        'Automerge waits: 2 unresolved review threads',
      ]);
      show(
        merging({
          enabled: true,
          held: {
            since: '2026-01-01T10:00:00.000Z',
            reason: 'Keep the old API?',
          },
        }),
      );
      expect(all('automerge-held')[0]).toContain('Keep the old API?');
      show(merging({ enabled: true, failure: 'GitHub: Merge conflict' }));
      expect(all('automerge-failure')[0]).toContain('GitHub: Merge conflict');
    });

    it('switches the review loop and shows where it stands', async () => {
      const looping = (
        state: Partial<PullRequestDto['automation']['reviewLoop']>,
      ) =>
        githubSession({
          pullRequests: [
            pull({
              automation: automation({
                autofix: true,
                automerge: { ...pull().automation.automerge, enabled: true },
                reviewLoop: { ...pull().automation.reviewLoop, ...state },
              }),
            }),
          ],
        });
      const { fixture, element, all } = await render(
        githubSession({ pullRequests: [pull()] }),
      );
      expect(all('review-loop-state')).toEqual([]);
      (
        element.querySelector(
          '[data-testid="review-loop-toggle"]',
        ) as HTMLElement
      ).click();
      const toggle = http.expectOne({
        method: 'PATCH',
        url: '/api/sessions/s1/pull-requests/1/automation',
      });
      expect(toggle.request.body).toEqual({ reviewLoop: true });
      toggle.flush(looping({ enabled: true, phase: 'review' }));

      const show = (session: SessionDto) => {
        fixture.componentRef.setInput('session', session);
        fixture.detectChanges();
      };
      show(looping({ enabled: true, phase: 'review', round: 0 }));
      expect(all('review-loop-state')).toEqual(['Loop round 1 · review']);
      show(looping({ enabled: true, phase: 'fix', round: 2 }));
      expect(all('review-loop-state')).toEqual(['Loop round 2 · Claude fixes']);
      show(looping({ enabled: true, phase: 'done', round: 3 }));
      expect(all('review-loop-state')).toEqual(['Loop satisfied · round 3']);
      show(
        looping({
          enabled: true,
          phase: 'review',
          paused: 'its review failed twice',
        }),
      );
      expect(all('review-loop-state')).toEqual([]);
      expect(all('review-loop-paused')).toEqual([
        'Loop paused: its review failed twice',
      ]);
    });

    it('offers to delete clones autoclose kept', async () => {
      const { all } = await render(
        githubSession({
          status: 'finished',
          autoclosedAt: '2026-01-01T11:00:00.000Z',
          pullRequests: [pull({ state: 'merged' })],
        }),
      );
      expect(all('kept-clones')[0]).toContain(
        'Autoclose kept the clone of acme/app',
      );
      expect(all('discard-clone')).toHaveLength(2);
    });

    it('shows what deleting a kept clone would lose before deleting it', async () => {
      const { fixture, all, click } = await render(
        githubSession({
          status: 'finished',
          autoclosedAt: '2026-01-01T11:00:00.000Z',
          pullRequests: [pull({ state: 'merged' })],
        }),
      );
      await click('discard-clone');
      http
        .expectOne(
          '/api/sessions/s1/repositories/r1/clone-loss?branch=claude/reply-with-pong-abc123',
        )
        .flush({
          repositoryId: 'r1',
          repository: 'acme/app',
          path: '/workspace/sessions/x/acme/app',
          uncommittedFiles: ['notes.txt'],
          uncommittedCount: 1,
          unpushedCommits: [
            { branch: 'claude/x', sha: 'abcdef1234567', subject: 'Local work' },
          ],
          unpushedCount: 1,
          stashes: 2,
          clean: false,
        });
      fixture.detectChanges();
      const dialog = all('discard-clone-dialog')[0];
      expect(dialog).toContain('Delete the clone of acme/app?');
      expect(dialog).toContain('cannot be undone');
      expect(all('loss-files')).toEqual(['notes.txt']);
      expect(all('loss-commits')).toEqual(['abcdef1 Local work (claude/x)']);
      expect(all('loss-stashes')).toEqual(['2 stash entries']);
      await click('discard-clone-confirm');
      const discard = http.expectOne({
        method: 'POST',
        url: '/api/sessions/s1/repositories/r1/discard-clone?branch=claude/reply-with-pong-abc123',
      });
      expect(discard.request.body).toEqual({ confirm: true });
      discard.flush(githubSession());
      fixture.detectChanges();
      expect(all('discard-clone-confirm')).toEqual([]);
      expect(TestBed.inject(Toasts).all()).toMatchObject([
        { title: 'Clone of acme/app deleted', kind: 'info' },
      ]);
    });
  });

  it('marks the working directory among repositories with one clone each', async () => {
    const first = githubSession().directories[0];
    const { element, all } = await render(
      sessionDto({
        directories: [
          first,
          {
            ...first,
            role: 'additional',
            path: '/workspace/sessions/x/acme/lib',
            repository: {
              id: 'r2',
              fullName: 'acme/lib',
              local: false,
              github: true,
            },
          },
        ],
      }),
    );
    const cards = [
      ...element.querySelectorAll('[data-testid="git-repository"]'),
    ].map((card) => words(card));
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatch(/^acme\/app working directory/);
    expect(cards[1]).not.toContain('working directory');
    expect(all('clone-count')).toEqual([]);
    expect(all('clone-branch')).toEqual([]);
  });

  it('shows each clone of a repository with its branch and its own pull requests', async () => {
    const base = githubSession();
    const first = base.directories[0];
    const session = sessionDto({
      directories: [
        first,
        {
          ...first,
          role: 'additional',
          path: `${first.path}-2`,
          branch: 'claude/reply-with-pong-abc123-2',
        },
      ],
      pullRequests: [
        pull(),
        pull({
          id: 2,
          number: 8,
          title: 'Second fix',
          headBranch: 'claude/reply-with-pong-abc123-2',
        }),
      ],
    });
    const { element, fixture, all } = await render(session);
    // One card names the repository once, its clones by their branch.
    expect(all('git-repository')).toHaveLength(1);
    expect(all('clone-count')).toEqual(['2 clones']);
    expect(
      words(element).match(/acme\/app/g)?.length,
      'the repository is named once',
    ).toBe(1);
    expect(all('git-clone')).toHaveLength(2);
    expect(all('clone-branch')).toEqual([
      'claude/reply-with-pong-abc123',
      'claude/reply-with-pong-abc123-2',
    ]);
    const clones = [...element.querySelectorAll('[data-testid="git-clone"]')];
    // The working directory is marked among the clones.
    expect(
      clones.map(
        (clone) =>
          clone.querySelector('[data-testid="clone-working-directory"]') !==
          null,
      ),
    ).toEqual([true, false]);
    expect(words(clones[0])).toContain('#7 Fix login');
    expect(words(clones[0])).not.toContain('#8');
    expect(words(clones[1])).toContain('#8 Second fix');

    // Push names the clone by its branch.
    (
      clones[1].querySelector('[data-testid="push"]') as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    const request = http.expectOne(
      (req) =>
        req.url === '/api/sessions/s1/repositories/r1/push' &&
        req.params.get('branch') === 'claude/reply-with-pong-abc123-2',
    );
    request.flush(session);
    fixture.detectChanges();
    expect(all('git-message')).toEqual([
      'Pushed claude/reply-with-pong-abc123-2',
    ]);
  });

  it('lists the pull request of a removed further branch under the first clone, with its branch', async () => {
    const first = githubSession().directories[0];
    const { element, all } = await render(
      sessionDto({
        directories: [
          first,
          {
            ...first,
            role: 'additional',
            path: `${first.path}-2`,
            branch: 'claude/reply-with-pong-abc123-2',
            state: 'removed',
            addition: {
              addedAt: '2026-01-01T10:00:00.000Z',
              by: 'claude',
              state: 'retired',
              error: null,
            },
          },
        ],
        pullRequests: [
          pull({
            id: 2,
            number: 8,
            title: 'Second fix',
            state: 'merged',
            headBranch: 'claude/reply-with-pong-abc123-2',
          }),
        ],
      }),
    );
    expect(all('git-clone')).toHaveLength(1);
    expect(all('pull-request')[0]).toContain('#8 Second fix');
    expect(
      element.querySelector('[data-testid="pull-request-branch"]')?.textContent,
    ).toContain('claude/reply-with-pong-abc123-2');
  });
  it('lists pull requests of a repository whose clones were all removed in a group of their own', async () => {
    const base = githubSession();
    const [app, tool] = base.directories;
    const { fixture, all } = await render(
      sessionDto({
        directories: [
          {
            ...app,
            role: 'additional',
            state: 'removed',
            addition: {
              addedAt: null,
              by: 'user',
              state: 'retired',
              error: null,
            },
          },
          { ...tool, role: 'main' },
        ],
        pullRequests: [pull({ state: 'merged' })],
      }),
    );
    expect(all('retired-pull-requests')).toHaveLength(1);
    expect(all('retired-pull-requests')[0]).toContain('acme/app');
    expect(all('retired-pull-requests')[0]).toContain('#7 Fix login');
    expect(all('retired-pull-requests')[0]).toContain(
      'claude/reply-with-pong-abc123',
    );
    // Its state is the same badge as for the clones that are left.
    const state = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="retired-pull-requests"] [data-testid="pull-request-state"]',
    );
    expect([...(state?.classList ?? [])]).toEqual(['badge', 'tone-merged']);
  });

  it('pushes by button and shows the outcome', async () => {
    const { fixture, all, click } = await render(githubSession());
    await click('push');
    const request = http.expectOne({
      method: 'POST',
      url: '/api/sessions/s1/repositories/r1/push?branch=claude/reply-with-pong-abc123',
    });
    request.flush(githubSession());
    fixture.detectChanges();
    expect(all('git-message')).toEqual([
      'Pushed claude/reply-with-pong-abc123',
    ]);
  });

  it('creates a pull request with title, body and base', async () => {
    const { fixture, element, all, click } = await render(githubSession());
    await click('create-pr');
    const body = element.querySelector(
      '[data-testid="pr-body"]',
    ) as HTMLTextAreaElement;
    body.value = 'Details';
    body.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(all('pr-submit')).toEqual(['Push and create pull request']);
    await click('pr-submit');
    const request = http.expectOne({
      method: 'POST',
      url: '/api/sessions/s1/repositories/r1/pull-requests?branch=claude/reply-with-pong-abc123',
    });
    expect(request.request.body).toEqual({
      title: 'Reply with pong',
      body: 'Details',
      base: 'main',
      draft: false,
    });
    request.flush(pull());
    fixture.detectChanges();
    expect(all('git-message')).toEqual(['Pull request #7 is open']);
    expect(all('pr-form')).toEqual([]);
  });

  it('says when the created pull request is a draft', async () => {
    const { fixture, all, click } = await render(githubSession());
    await click('create-pr');
    await click('pr-submit');
    http
      .expectOne({
        method: 'POST',
        url: '/api/sessions/s1/repositories/r1/pull-requests?branch=claude/reply-with-pong-abc123',
      })
      .flush(pull({ draft: true }));
    fixture.detectChanges();
    expect(all('git-message')).toEqual(['Pull request #7 is a draft']);
  });

  it('shows errors of the API', async () => {
    const { fixture, all, click } = await render(githubSession());
    await click('push');
    http
      .expectOne(
        '/api/sessions/s1/repositories/r1/push?branch=claude/reply-with-pong-abc123',
      )
      .flush(
        {
          message:
            'The remote branch has commits the session clone does not have',
        },
        { status: 409, statusText: 'Conflict' },
      );
    fixture.detectChanges();
    expect(all('git-message')[0]).toContain('remote branch has commits');
  });

  it('shows nothing for sessions without remote repositories', async () => {
    const { element } = await render(sessionDto({ directories: [] }));
    expect(element.querySelector('[data-testid="git-panel"]')).toBeNull();
  });
});
