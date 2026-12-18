import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Subject, type Subscription } from 'rxjs';
import type {
  PullRequestCheckDto,
  PullRequestChecksDto,
  PullRequestCheckState,
} from '@claude-remote-manager/shared-types';
import { GitHubApiError, GitHubRateLimitError } from '../github/github-errors';
import { GitHubService } from '../github/github.service';
import { isGitHubRepository } from '../repositories/repository-credentials';
import { RepositoryRepository } from '../repositories/repository.repository';
import {
  SessionGitService,
  type SessionPush,
} from '../sessions/session-git.service';
import {
  SessionRepository,
  type PullRequestRecord,
} from '../sessions/session.repository';
import { SessionsService } from '../sessions/sessions.service';
import { ViewerPresence } from '../sessions/viewer-presence';
import {
  FAILED_CONCLUSIONS,
  PullRequestFeedback,
  type CheckResult,
} from './pull-request-feedback';

export interface PullRequestChecksTiming {
  /** Polling of viewed sessions (0: off). */
  pollMs: number;
  /** Settled checks of a viewed session are read again after this time. */
  staleMs: number;
  /** A read waits this long after the last request for one... */
  debounceMs: number;
  /** ...but no longer than this after the first one. */
  maxWaitMs: number;
  /**
   * Running checks of a viewed session are read at every poll for this
   * long after the head commit's checks were first read (then like
   * settled ones: a status that never resolves costs no more requests).
   */
  runningWindowMs: number;
  /** The same for a head commit without any checks (yet). */
  emptyWindowMs: number;
  /**
   * After a push, a pull request whose head GitHub does not show yet is
   * read again after this time (a few times).
   */
  headRetryMs: number;
  /**
   * A session waits this long for the checks of a new head commit to show
   * up (`CI of #12`) before a pull request without CI no longer holds it.
   */
  ciStartMs: number;
  /**
   * Once the checks of a pull request with autofix settled, the session
   * waits at most this long for the PR automation to look at them.
   */
  ciSettleMs: number;
}

export const PR_CHECKS_TIMING = Symbol('PR_CHECKS_TIMING');

export const DEFAULT_CHECKS_TIMING: PullRequestChecksTiming = {
  pollMs: 30_000,
  staleMs: 5 * 60_000,
  debounceMs: 3_000,
  maxWaitMs: 10_000,
  runningWindowMs: 60 * 60_000,
  emptyWindowMs: 5 * 60_000,
  headRetryMs: 10_000,
  ciStartMs: 60_000,
  ciSettleMs: 2 * 60_000,
};

/** Reads of a pull request after a push until it shows the pushed head. */
const HEAD_RETRIES = 4;

/** Checks kept per pull request (the most important first). */
export const MAX_CHECKS = 200;
/** Characters of a check name kept. */
export const MAX_CHECK_NAME = 200;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Order of the states in the list: what needs attention first. */
const STATE_ORDER: PullRequestCheckState[] = [
  'failure',
  'pending',
  'cancelled',
  'success',
  'neutral',
  'skipped',
];

/** The state of a check run or commit status as the view shows it. */
export function checkState(check: CheckResult): PullRequestCheckState {
  if (check.status !== 'completed') {
    return 'pending';
  }
  const conclusion = check.conclusion ?? '';
  if (FAILED_CONCLUSIONS.has(conclusion) || conclusion === 'action_required') {
    return 'failure';
  }
  switch (conclusion) {
    case 'success':
    case 'neutral':
    case 'skipped':
      return conclusion;
    case 'cancelled':
    case 'stale':
      return 'cancelled';
    default:
      // A completed check without a known conclusion: still settling.
      return 'pending';
  }
}

/**
 * The checks of a head commit as the view shows them, sorted, at most
 * {@link MAX_CHECKS}. `readAt`: when the read started.
 */
export function checksDto(
  headSha: string,
  checks: CheckResult[],
  readAt: Date,
): PullRequestChecksDto {
  const list = checks
    .map(
      (check): PullRequestCheckDto => ({
        name: check.name.slice(0, MAX_CHECK_NAME),
        state: checkState(check),
        url: safeUrl(check.url),
      }),
    )
    .sort(
      (a, b) =>
        STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, MAX_CHECKS);
  return { headSha, readAt: readAt.toISOString(), checks: list };
}

/** Only web links reach the view (they come from GitHub apps). */
function safeUrl(url: string | null): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

function sameChecks(
  a: PullRequestChecksDto | null,
  b: PullRequestChecksDto,
): boolean {
  return (
    a !== null &&
    a.headSha === b.headSha &&
    a.checks.length === b.checks.length &&
    a.checks.every(
      (check, index) =>
        check.name === b.checks[index].name &&
        check.state === b.checks[index].state &&
        check.url === b.checks[index].url,
    )
  );
}

interface ScheduledRead {
  timer: ReturnType<typeof setTimeout>;
  /** First and last request of this batch (ms). */
  firstAt: number;
  lastAt: number;
}

/**
 * Keeps the CI checks of open session pull requests up to date for the
 * view (`PullRequestDto.checks`), for every open pull request, with or
 * without automation: read when a pull request is created or re-read with
 * a new head commit or after a push (debounced; skipped when the PR
 * automation read them meanwhile), by the PR automation's own reads, and every {@link
 * PullRequestChecksTiming.pollMs} for sessions someone looks at or that
 * wait for CI while checks run (settled ones after {@link
 * PullRequestChecksTiming.staleMs}). Changes are published as session
 * updates.
 *
 * It also tells the session whether it waits for the CI of a pull request
 * (`SessionsService.setCiWait`): while the head commit's checks run (at
 * most {@link PullRequestChecksTiming.runningWindowMs}), and for {@link
 * PullRequestChecksTiming.ciStartMs} after a new head commit without
 * checks yet. Once they settled on a pull request with autofix, during a
 * turn, or while Claude said it goes on by itself (`set_waiting_state`
 * "work"), the wait
 * goes on until the PR automation looked at them (`settled$`), so that a
 * run, ready message or wake follows without `Ready` in between.
 */
@Injectable()
export class PullRequestChecksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PullRequestChecksService.name);
  private readonly timing: PullRequestChecksTiming;
  private readonly timers = new Map<number, ScheduledRead>();
  private readonly reading = new Map<number, Promise<void>>();
  private readonly again = new Set<number>();
  /** When the checks of a pull request's head commit were first read. */
  private readonly firstRead = new Map<
    number,
    { headSha: string; at: number }
  >();
  /**
   * The view's last read of a merge commit's checks (also a failed one),
   * and whether it failed after autoclose decided: then it gives up.
   */
  private readonly mergeReads = new Map<
    number,
    { sha: string; at: number; gaveUp: boolean }
  >();
  private readonly subscriptions: Subscription[] = [];
  /** Re-reads of pull requests whose pushed head GitHub did not show yet. */
  private readonly headRetries = new Set<ReturnType<typeof setTimeout>>();
  private readonly settled = new Subject<number>();
  /**
   * Pull requests whose checks settled while the session waited for them,
   * with autofix or while Claude goes on by itself: the PR automation
   * should look now.
   */
  readonly settled$ = this.settled.asObservable();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  private pausedUntil = 0;
  private stopped = false;

  constructor(
    private readonly records: SessionRepository,
    private readonly repositories: RepositoryRepository,
    private readonly sessions: SessionsService,
    private readonly sessionGit: SessionGitService,
    private readonly github: GitHubService,
    private readonly feedback: PullRequestFeedback,
    private readonly presence: ViewerPresence,
    @Optional()
    @Inject(PR_CHECKS_TIMING)
    timing?: PullRequestChecksTiming,
  ) {
    this.timing = timing ?? DEFAULT_CHECKS_TIMING;
  }

  onModuleInit(): void {
    this.subscriptions.push(
      this.sessionGit.refreshed$.subscribe((pull) => {
        if (this.outdated(pull)) {
          // A new pull request or head commit: the session waits for its
          // CI right away, not only once the checks were read (the turn
          // creating the pull request usually ends before that).
          this.startCiWait(pull);
          this.schedule(pull.id);
        }
      }),
      this.sessionGit.pushed$.subscribe((push) => this.onPush(push)),
      // Merged or closed: nothing to wait for any more.
      this.sessionGit.closed$.subscribe((pull) =>
        this.sessions.setCiWait(pull.sessionId, pull.id, null),
      ),
    );
    if (this.timing.pollMs > 0) {
      this.pollTimer = setInterval(() => void this.poll(), this.timing.pollMs);
      this.pollTimer.unref?.();
    }
    // Checks that ran before a restart: read again, so that their sessions
    // show that they wait for them.
    for (const session of this.records.list('exclude')) {
      for (const pull of session.pullRequests) {
        if (
          pull.state === 'open' &&
          pull.checks?.headSha === pull.headSha &&
          pull.checks.checks.some((check) => check.state === 'pending')
        ) {
          this.schedule(pull.id);
        }
      }
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    for (const subscription of this.subscriptions) {
      subscription.unsubscribe();
    }
    for (const timer of this.headRetries) {
      clearTimeout(timer);
    }
    this.headRetries.clear();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    for (const scheduled of this.timers.values()) {
      clearTimeout(scheduled.timer);
    }
    this.timers.clear();
  }

  /**
   * A session branch was pushed: the session waits for the CI of its open
   * pull requests from that branch right away (the turn usually ends
   * before GitHub reports the new head commit and its checks), and they
   * are re-read.
   */
  private onPush(push: SessionPush): void {
    const session = this.records.get(push.sessionId);
    for (const pull of session?.pullRequests ?? []) {
      if (
        pull.state === 'open' &&
        pull.repositoryId === push.repositoryId &&
        pull.headBranch === push.branch &&
        pull.headSha !== push.commit
      ) {
        this.startCiWait(pull);
        void this.refreshHead(pull.id, push.commit, HEAD_RETRIES);
      }
    }
  }

  /**
   * The session waits for the CI of a pull request whose checks are not
   * read yet, for at most {@link PullRequestChecksTiming.ciStartMs} (unless
   * it waits for it already).
   */
  private startCiWait(pull: PullRequestRecord): void {
    if (
      pull.state === 'open' &&
      this.sessions.ciWaitPhase(pull.sessionId, pull.id) === null
    ) {
      this.sessions.setCiWait(pull.sessionId, pull.id, {
        phase: 'running',
        untilMs: Date.now() + this.timing.ciStartMs,
      });
    }
  }

  /**
   * Re-reads a pull request until GitHub shows the pushed commit as its
   * head (`refreshed$` then schedules the read of its checks), a few times.
   */
  private async refreshHead(
    pullRequestId: number,
    commit: string,
    attempts: number,
  ): Promise<void> {
    if (this.stopped || !this.github.configured) {
      return;
    }
    try {
      const pull = await this.sessionGit.refreshPullRequest(pullRequestId);
      if (!pull || pull.state !== 'open' || pull.headSha === commit) {
        return;
      }
    } catch (error) {
      this.logger.warn(
        `Reading pull request ${pullRequestId} after a push failed: ${errorText(error)}`,
      );
    }
    if (attempts > 1 && !this.stopped) {
      const timer = setTimeout(() => {
        this.headRetries.delete(timer);
        void this.refreshHead(pullRequestId, commit, attempts - 1);
      }, this.timing.headRetryMs);
      timer.unref?.();
      this.headRetries.add(timer);
    }
  }

  /**
   * Checks the PR automation read (starting at `readAt`) for a pull
   * request's head commit anyway: stored without another request (and
   * without announcing settled ones on `settled$`: the automation acts on
   * them already).
   */
  store(
    pullRequestId: number,
    headSha: string,
    checks: CheckResult[],
    readAt: Date,
  ): void {
    const pull = this.records.pullRequest(pullRequestId);
    if (!pull || pull.state !== 'open' || pull.headSha !== headSha) {
      return;
    }
    this.save(pull, checksDto(headSha, checks, readAt), false);
  }

  /**
   * Checks read (starting at `readAt`) for the merge commit of a merged
   * pull request whose CI autoclose watches: stored for the view (unless
   * newer ones are), a change published. They do not make the session
   * wait: the PR automation decides that (`mergeCiState`).
   */
  storeMergeCommit(
    pullRequestId: number,
    mergeCommitSha: string,
    checks: CheckResult[],
    readAt: Date,
  ): void {
    const pull = this.records.pullRequest(pullRequestId);
    if (
      !pull ||
      pull.state !== 'merged' ||
      pull.mergeCommitSha !== mergeCommitSha ||
      pull.mergeCiState === null
    ) {
      return;
    }
    const stored = pull.checks ?? null;
    if (
      stored?.headSha === mergeCommitSha &&
      Date.parse(stored.readAt) > readAt.getTime()
    ) {
      return;
    }
    const dto = checksDto(mergeCommitSha, checks, readAt);
    this.records.setPullRequestChecks(pull.id, dto);
    if (!sameChecks(stored, dto)) {
      this.sessions.publishUpdate(pull.sessionId);
    }
  }

  /**
   * Re-reads the checks of a merge commit autoclose waits for, for a
   * session someone looks at (the PR automation reads them less often).
   * Errors other than the rate limit are logged.
   */
  private async readMergeCommit(pull: PullRequestRecord): Promise<void> {
    const sha = pull.mergeCommitSha;
    const repository = this.repositories.get(pull.repositoryId);
    if (!sha || !repository || !isGitHubRepository(repository)) {
      return;
    }
    const readAt = new Date();
    this.mergeReads.set(pull.id, {
      sha,
      at: readAt.getTime(),
      gaveUp: false,
    });
    try {
      const checks = await this.feedback.checks(
        {
          githubRepositoryId: repository.githubRepositoryId,
          fullName: `${repository.owner}/${repository.name}`,
        },
        sha,
      );
      if (!this.stopped) {
        this.storeMergeCommit(pull.id, sha, checks, readAt);
      }
    } catch (error) {
      if (error instanceof GitHubRateLimitError) {
        this.pausedUntil = error.resetAt.getTime();
        this.logger.warn(
          `GitHub's rate limit pauses reading checks until ${error.resetAt.toISOString()}`,
        );
        return;
      }
      if (this.records.pullRequest(pull.id)?.mergeCiState !== 'waiting') {
        // Autoclose decided already (e.g. the commit became unreadable):
        // the stored checks stay as they are.
        this.mergeReads.set(pull.id, {
          sha,
          at: readAt.getTime(),
          gaveUp: true,
        });
        return;
      }
      if (
        error instanceof GitHubApiError &&
        (error.githubStatus === 404 || error.githubStatus === 422)
      ) {
        // Not there yet (right after the merge) or gone: the PR
        // automation decides on that.
        return;
      }
      this.logger.warn(
        `Reading the checks of the merge commit of pull request ${pull.id} failed: ${errorText(error)}`,
      );
    }
  }

  /**
   * Reads a pull request's checks once requests stop coming for {@link
   * PullRequestChecksTiming.debounceMs} (at most {@link
   * PullRequestChecksTiming.maxWaitMs} after the first). The read is
   * skipped when checks read after the last request are stored by then.
   */
  schedule(pullRequestId: number): void {
    if (this.stopped) {
      return;
    }
    const now = Date.now();
    const scheduled = this.timers.get(pullRequestId);
    const firstAt = scheduled?.firstAt ?? now;
    if (scheduled) {
      clearTimeout(scheduled.timer);
    }
    const delay = Math.max(
      0,
      Math.min(this.timing.debounceMs, firstAt + this.timing.maxWaitMs - now),
    );
    const timer = setTimeout(() => {
      this.timers.delete(pullRequestId);
      void this.read(pullRequestId, now);
    }, delay);
    timer.unref?.();
    this.timers.set(pullRequestId, { timer, firstAt, lastAt: now });
  }

  /**
   * Reads the checks of a pull request's head commit from GitHub and
   * publishes them when they changed; with `after` (ms) only when the
   * stored ones were read before that. One read per pull request at a
   * time; one asked for meanwhile runs afterwards. Errors are logged.
   */
  read(pullRequestId: number, after?: number): Promise<void> {
    const running = this.reading.get(pullRequestId);
    if (running) {
      this.again.add(pullRequestId);
      return running;
    }
    const task = (async () => {
      try {
        let skipIfReadAfter = after;
        do {
          this.again.delete(pullRequestId);
          await this.readOnce(pullRequestId, skipIfReadAfter);
          skipIfReadAfter = undefined;
        } while (this.again.has(pullRequestId) && !this.stopped);
      } catch (error) {
        if (error instanceof GitHubRateLimitError) {
          this.pausedUntil = error.resetAt.getTime();
        }
        this.logger.warn(
          `Reading the checks of pull request ${pullRequestId} failed: ${errorText(error)}`,
        );
      } finally {
        this.reading.delete(pullRequestId);
      }
    })();
    this.reading.set(pullRequestId, task);
    return task;
  }

  /**
   * Viewed sessions and those that wait for CI: their open pull requests
   * are re-read from GitHub (at most once a minute, for a new head commit),
   * and their checks when {@link due}. Errors are logged.
   */
  poll(): Promise<void> {
    if (!this.polling) {
      const polling = this.pollOnce()
        .catch((error: unknown) =>
          this.logger.warn(`Polling checks failed: ${errorText(error)}`),
        )
        .finally(() => {
          if (this.polling === polling) {
            this.polling = null;
          }
        });
      this.polling = polling;
    }
    return this.polling;
  }

  private async pollOnce(): Promise<void> {
    if (!this.github.configured || this.stopped) {
      return;
    }
    const viewed = new Set(this.presence.viewedSessions());
    const sessionIds = new Set([
      ...viewed,
      ...this.sessions.ciWaitingSessions(),
    ]);
    for (const sessionId of sessionIds) {
      if (this.stopped || Date.now() < this.pausedUntil) {
        return;
      }
      const session = this.records.get(sessionId);
      if (viewed.has(sessionId)) {
        // After a merge: the CI autoclose watches.
        for (const pull of session?.pullRequests ?? []) {
          if (this.stopped || Date.now() < this.pausedUntil) {
            return;
          }
          if (this.mergeDue(pull)) {
            await this.readMergeCommit(pull);
          }
        }
      }
      if (!session?.pullRequests.some((pull) => pull.state === 'open')) {
        continue;
      }
      try {
        // A new head commit (or a merge) shows up here; `refreshed$` then
        // schedules a read of its checks.
        await this.sessionGit.refreshPullRequests(sessionId);
      } catch (error) {
        // E.g. the session was deleted meanwhile.
        this.logger.warn(
          `Polling session ${sessionId} failed: ${errorText(error)}`,
        );
        continue;
      }
      if (this.stopped) {
        return;
      }
      for (const pull of this.records.get(sessionId)?.pullRequests ?? []) {
        if (this.stopped) {
          return;
        }
        if (
          pull.state === 'open' &&
          // Not viewed: only the pull requests the session waits for.
          (viewed.has(sessionId) ||
            this.sessions.ciWaitPhase(sessionId, pull.id) !== null) &&
          this.due(pull)
        ) {
          await this.read(pull.id);
        }
      }
    }
  }

  private async readOnce(
    pullRequestId: number,
    skipIfReadAfter?: number,
  ): Promise<void> {
    if (
      !this.github.configured ||
      this.stopped ||
      Date.now() < this.pausedUntil
    ) {
      return;
    }
    const pull = this.records.pullRequest(pullRequestId);
    if (!pull || pull.state !== 'open' || !pull.headSha) {
      return;
    }
    if (
      skipIfReadAfter !== undefined &&
      pull.checks?.headSha === pull.headSha &&
      Date.parse(pull.checks.readAt) >= skipIfReadAfter
    ) {
      // The PR automation read them after the request came.
      return;
    }
    const repository = this.repositories.get(pull.repositoryId);
    if (!repository || !isGitHubRepository(repository)) {
      return;
    }
    const headSha = pull.headSha;
    const startedAt = new Date();
    const checks = await this.feedback.checks(
      {
        githubRepositoryId: repository.githubRepositoryId,
        fullName: `${repository.owner}/${repository.name}`,
      },
      headSha,
    );
    if (this.stopped) {
      return;
    }
    // The head may have moved meanwhile: then these are an older commit's.
    const current = this.records.pullRequest(pullRequestId);
    if (current?.state === 'open' && current.headSha === headSha) {
      this.save(current, checksDto(headSha, checks, startedAt));
    }
  }

  /**
   * Stores the checks unless newer ones of the same commit are stored (an
   * overlapping read finished first); a change is published as a session
   * update.
   */
  private save(
    pull: PullRequestRecord,
    checks: PullRequestChecksDto,
    announce = true,
  ): void {
    const stored = pull.checks ?? null;
    if (
      stored?.headSha === checks.headSha &&
      Date.parse(stored.readAt) > Date.parse(checks.readAt)
    ) {
      return;
    }
    const first = this.firstRead.get(pull.id);
    if (first?.headSha !== checks.headSha) {
      this.firstRead.set(pull.id, {
        headSha: checks.headSha,
        at: Date.parse(checks.readAt),
      });
    }
    this.records.setPullRequestChecks(pull.id, checks);
    if (!sameChecks(stored, checks)) {
      this.sessions.publishUpdate(pull.sessionId);
    }
    this.updateCiWait(
      pull,
      checks,
      stored?.headSha !== checks.headSha,
      announce,
    );
  }

  /**
   * Whether the pull request's session waits for its CI, after its checks
   * were read (`newHead`: the first read for this head commit).
   */
  private updateCiWait(
    pull: PullRequestRecord,
    checks: PullRequestChecksDto,
    newHead: boolean,
    announce: boolean,
  ): void {
    const now = Date.now();
    const firstAt = this.firstRead.get(pull.id)?.at ?? now;
    const phase = this.sessions.ciWaitPhase(pull.sessionId, pull.id);
    if (checks.checks.some((check) => check.state === 'pending')) {
      this.sessions.setCiWait(pull.sessionId, pull.id, {
        phase: 'running',
        untilMs: firstAt + this.timing.runningWindowMs,
      });
    } else if (checks.checks.length === 0) {
      // Right after a push GitHub may not list the checks yet.
      this.sessions.setCiWait(
        pull.sessionId,
        pull.id,
        newHead || phase === 'running'
          ? { phase: 'running', untilMs: firstAt + this.timing.ciStartMs }
          : null,
      );
    } else if (
      phase === 'running' &&
      (pull.autofix ||
        this.records.get(pull.sessionId)?.status === 'running' ||
        this.sessions.claudeGoesOn(pull.sessionId))
    ) {
      // The PR automation looks first: a run, a ready message, or a wake
      // of Claude, who said (or may still say in its turn) that it goes
      // on by itself.
      this.sessions.setCiWait(pull.sessionId, pull.id, {
        phase: 'settling',
        untilMs: now + this.timing.ciSettleMs,
      });
      if (announce) {
        this.settled.next(pull.id);
      }
    } else if (phase !== 'settling') {
      // A wait for the PR automation ends when it looked (or timed out).
      this.sessions.setCiWait(pull.sessionId, pull.id, null);
    }
  }

  /**
   * The checks of a merge commit autoclose watches should be read again
   * for the view: while autoclose waits for them, or while some still run
   * after it decided (a failure counts at once); like running checks of an
   * open pull request within {@link PullRequestChecksTiming.runningWindowMs}
   * of the first read (then after {@link PullRequestChecksTiming.staleMs}),
   * and not when the PR automation or the view read them (or tried to)
   * within half a poll; a read that fails after autoclose decided ends it.
   */
  private mergeDue(pull: PullRequestRecord): boolean {
    const sha = pull.mergeCommitSha;
    if (pull.state !== 'merged' || !sha || pull.mergeCiState === null) {
      return false;
    }
    const stored = pull.checks?.headSha === sha ? pull.checks : null;
    const running =
      stored?.checks.some((check) => check.state === 'pending') ?? false;
    if (pull.mergeCiState !== 'waiting' && !running) {
      return false;
    }
    const attempt = this.mergeReads.get(pull.id);
    const lastAttempt = attempt?.sha === sha ? attempt : null;
    if (lastAttempt?.gaveUp && pull.mergeCiState !== 'waiting') {
      return false;
    }
    const now = Date.now();
    // Failed reads count too: they leave `readAt` as it is.
    const sinceRead = Math.min(
      stored ? now - Date.parse(stored.readAt) : Infinity,
      lastAttempt ? now - lastAttempt.at : Infinity,
    );
    if (!stored) {
      return sinceRead >= this.timing.pollMs / 2;
    }
    let first = this.firstRead.get(pull.id);
    if (first?.headSha !== sha) {
      first = { headSha: sha, at: now };
      this.firstRead.set(pull.id, first);
    }
    return (
      (now - first.at < this.timing.runningWindowMs &&
        sinceRead >= this.timing.pollMs / 2) ||
      sinceRead >= this.timing.staleMs
    );
  }

  /** The stored checks are not those of the current head commit. */
  private outdated(pull: PullRequestRecord): boolean {
    return (
      pull.state === 'open' &&
      pull.headSha !== null &&
      pull.checks?.headSha !== pull.headSha
    );
  }

  /**
   * A viewed pull request's checks should be read again: never read for
   * the head commit; running (or none yet) and within their window; or
   * older than {@link PullRequestChecksTiming.staleMs}.
   */
  private due(pull: PullRequestRecord): boolean {
    const checks = pull.checks;
    if (!checks || this.outdated(pull)) {
      return true;
    }
    const now = Date.now();
    let first = this.firstRead.get(pull.id);
    if (first?.headSha !== checks.headSha) {
      // Not read since a restart: the window starts now.
      first = { headSha: checks.headSha, at: now };
      this.firstRead.set(pull.id, first);
    }
    const window =
      checks.checks.length === 0
        ? this.timing.emptyWindowMs
        : checks.checks.some((check) => check.state === 'pending')
          ? this.timing.runningWindowMs
          : 0;
    return (
      now - first.at < window ||
      now - Date.parse(checks.readAt) >= this.timing.staleMs
    );
  }
}
