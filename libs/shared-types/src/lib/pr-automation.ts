/**
 * PR automation per pull request of a session (both switches off by
 * default):
 * - autofix: a failed CI check of the pull request's head commit, or new
 *   review feedback from someone with write access to the repository,
 *   continues the session with that content (as untrusted context);
 *   Claude may then push exactly the session branch without asking (the
 *   app pushes it, without force); once the head commit passed all
 *   checks and is approved, the session is told so; when
 *   GitHub reports merge conflicts with the base branch, the session is
 *   asked to rebase onto it and may push the session branch with
 *   `--force-with-lease` without asking (the app pushes it, with a lease);
 * - autoclose: when the pull request is merged or closed and the session
 *   has no open pull request left, the session ends and its clones are
 *   removed, except clones with work that is not on GitHub;
 * - automerge (only with autofix): the app merges the pull request itself
 *   once its head commit passed all checks, is approved and no review
 *   thread is unresolved (rebase, else squash, else a merge commit; where
 *   the base branch requires a merge queue, it adds it to the queue);
 *   Claude can pause it for the owner's decision, which the owner's next
 *   message lifts;
 * - review loop (only with automerge): independent reviews of the session
 *   repeat, each round's findings going to Claude, until a review finds
 *   nothing above `nit`; Claude then fixes the fitting nits without a
 *   further review, and automerge merges only once the loop is satisfied.
 */

/**
 * What started an autofix run; `ready`: the session was told that the
 * pull request passed all checks and is approved; `conflict`:
 * the pull request has merge conflicts with its base branch (failed checks
 * and feedback may come along); `queue`: the merge queue removed the
 * pull request without merging it.
 */
export type AutofixTrigger =
  | 'ci'
  | 'review'
  | 'ci+review'
  | 'conflict'
  | 'queue'
  | 'ready';

/**
 * A pull request in its base branch's merge queue, added by the app
 * (automerge) or by Claude (`merge_pull_request`): GitHub merges it once
 * the queue's checks pass.
 */
export interface MergeQueueDto {
  /** When it was added. */
  since: string;
  /** 1-based place in the queue as last read, `null` if unknown. */
  position: number | null;
  /** GitHub's state of the entry (`QUEUED`, `AWAITING_CHECKS`, ...). */
  state: string | null;
}

export interface PullRequestAutomationDto {
  autofix: boolean;
  autoclose: boolean;
  automerge: AutomergeStateDto;
  reviewLoop: ReviewLoopStateDto;
  /** An autofix run is going on in the session. */
  running: boolean;
  lastRunAt: string | null;
  lastTrigger: AutofixTrigger | null;
}

/** Automerge of a pull request (see the comment at the top). */
export interface AutomergeStateDto {
  enabled: boolean;
  /** Claude asked for the owner's decision; their next message lifts it. */
  held: { since: string; reason: string } | null;
  /** GitHub refused to merge the current head commit (no retry for it). */
  failure: string | null;
  /**
   * What keeps the green, approved head commit from being merged now
   * (e.g. unresolved review threads); `null` otherwise.
   */
  waiting: string | null;
}

/**
 * Where a review loop stands: `review`: a round is due once the session's
 * turn is over (or runs); `fix`: the session works on the findings of
 * the last round; `done`: satisfied, no further round.
 */
export type ReviewLoopPhase = 'review' | 'fix' | 'done';

/** The review loop of a pull request (see the comment at the top). */
export interface ReviewLoopStateDto {
  enabled: boolean;
  /** `null` while off. */
  phase: ReviewLoopPhase | null;
  /** Rounds finished since it was turned on. */
  round: number;
  /** Why it pauses until the owner's next message; `null` if it runs. */
  paused: string | null;
}

/**
 * Body of `PATCH /api/sessions/:id/pull-requests/:pullRequestId/automation`;
 * every field is optional.
 */
export interface UpdatePullRequestAutomationRequest {
  autofix?: boolean;
  autoclose?: boolean;
  /**
   * Turning it on turns autofix on too; turning autofix off turns it off.
   * Turning it on (again) lifts a hold and retries a refused merge.
   */
  automerge?: boolean;
  /**
   * Turning it on turns automerge (and autofix) on and starts the loop
   * from round 1; turning automerge or autofix off turns it off.
   */
  reviewLoop?: boolean;
}

/**
 * What deleting a session clone would lose: changes that are not on
 * GitHub. `GET /api/sessions/:id/repositories/:repositoryId/clone-loss`.
 */
export interface CloneLossReport {
  repositoryId: string;
  repository: string;
  path: string;
  /** Uncommitted (modified, staged, untracked and not ignored) files. */
  uncommittedFiles: string[];
  /** Total count; `uncommittedFiles` lists at most the first 50. */
  uncommittedCount: number;
  /** Commits on local branches that no remote branch has. */
  unpushedCommits: { branch: string; sha: string; subject: string }[];
  /** Total count; the list holds at most 50. */
  unpushedCount: number;
  /** Entries in `git stash list`. */
  stashes: number;
  /** Nothing would be lost. */
  clean: boolean;
}

/** Body of `POST /api/sessions/:id/repositories/:repositoryId/discard-clone`. */
export interface DiscardCloneRequest {
  /** Must be `true`: the user confirmed the loss shown to them. */
  confirm: boolean;
}
