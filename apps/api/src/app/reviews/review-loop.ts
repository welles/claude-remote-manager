import type {
  RepositoryDiff,
  ReviewFinding,
  ReviewLoopPhase,
  SessionDiffResponse,
} from '@claude-remote-manager/shared-types';
import type {
  PullRequestRecord,
  SessionRecord,
} from '../sessions/session.repository';
import { changedRepositories, cloneKey } from './review-prompt';

/**
 * The review loop of a session's pull requests (switch "Review loop", see
 * `PrAutomationService.update`): independent reviews repeat until one finds
 * nothing above `nit`. A round of the loop reviews the clones of the pull
 * requests whose loop is on (one review for all of them), with the
 * session's other changes as context only; each pull request counts the
 * findings on its own clone (its round, its state). Pauses (the owner's
 * question, a stall, failed reviews) hold the session's loop as a whole.
 */

/** Failed reviews of the loop in a row before it pauses. */
export const REVIEW_LOOP_MAX_FAILURES = 2;

/** The session's open pull requests whose review loop is on. */
export function loopPullRequests(record: SessionRecord): PullRequestRecord[] {
  return record.pullRequests.filter(
    (pull) => pull.state === 'open' && pull.reviewLoop && pull.automerge,
  );
}

/** A loop's phase as stored (`review` when not set yet). */
export function loopPhase(pull: PullRequestRecord): ReviewLoopPhase {
  return (pull.reviewLoopState as ReviewLoopPhase | null) ?? 'review';
}

/**
 * What the loop wants once the session's turn is over: `review`: a round
 * starts; `stall`: the findings of the last round were not acted on (the
 * diff did not change), the loop pauses; `wait`: nothing for now (paused,
 * waiting for the owner, or the findings were not taken up yet); `null`:
 * no loop, or it is satisfied.
 */
export type LoopDecision = 'review' | 'stall' | 'wait' | null;

/**
 * `recheck`: the last round satisfied every pull request it counted for,
 * but had findings above `nit` on other changes, which Claude works on.
 */
export function loopDecision(
  pulls: PullRequestRecord[],
  fingerprint: (pull: PullRequestRecord) => string,
  findingsPending: boolean,
  recheck = false,
): LoopDecision {
  if (pulls.length === 0) {
    return null;
  }
  if (
    pulls.some(
      (pull) => pull.reviewLoopPaused !== null || pull.automergeHeldAt !== null,
    )
  ) {
    return 'wait';
  }
  const fixing = pulls.filter((pull) => loopPhase(pull) === 'fix');
  if ((fixing.length > 0 || recheck) && findingsPending) {
    // Also when another pull request wants a round: it would review the
    // clones whose findings Claude did not take up yet.
    return 'wait';
  }
  if (pulls.some((pull) => loopPhase(pull) === 'review')) {
    return 'review';
  }
  const changed = pulls.some(
    (pull) => pull.reviewLoopDiff !== fingerprint(pull),
  );
  if (fixing.length === 0) {
    // `recheck`: the last round's findings were all on other changes; a
    // turn on them that changed a satisfied clone needs a round.
    return recheck && changed ? 'review' : null;
  }
  // A stall only when none of the loop's clones changed: a turn on the
  // findings may have changed a satisfied pull request's clone instead,
  // which a round has to see. (A fingerprint stored before they were per
  // clone never matches: one extra round after the update.)
  return changed ? 'review' : 'stall';
}

/** Whether a round with these findings satisfies the loop. */
export function satisfies(findings: ReviewFinding[]): boolean {
  return findings.every((finding) => finding.severity === 'nit');
}

/** `owner/name#12, owner/name#13`. */
export function loopNames(pulls: PullRequestRecord[]): string {
  return pulls
    .map((pull) => `${pull.repositoryName}#${pull.number}`)
    .join(', ');
}

/**
 * The clone of a pull request in a session diff (its repository and head
 * branch; the only clone of its repository if none has that branch), its
 * key or `null` when the diff has none.
 */
export function pullCloneKey(
  pull: Pick<PullRequestRecord, 'repositoryId' | 'headBranch'>,
  diff: SessionDiffResponse,
): string | null {
  const clones = diff.repositories.filter(
    (repository) => repository.repositoryId === pull.repositoryId,
  );
  const clone =
    clones.find((repository) => repository.branch === pull.headBranch) ??
    (clones.length === 1 ? clones[0] : undefined);
  return clone ? cloneKey(clone) : null;
}

/**
 * The changed clone a finding is about (by the repository and branch the
 * reviewer named), its key or `null` when it names none or it is not
 * clear which.
 */
export function findingCloneKey(
  finding: ReviewFinding,
  repositories: RepositoryDiff[],
): string | null {
  if (!finding.repository) {
    return null;
  }
  // Also as the prompt's headings name it: `Context: owner/name`,
  // `owner/name (branch b)`.
  const heading = /^(?:context:\s*)?(.*?)(?:\s*\(branch ([^)]*)\))?$/i.exec(
    finding.repository.trim(),
  );
  const named = (heading?.[1] ?? finding.repository).trim().toLowerCase();
  const branch = finding.branch ?? heading?.[2]?.trim() ?? null;
  const clones = repositories.filter(
    (repository) => repository.repository.toLowerCase() === named,
  );
  const clone =
    clones.length === 1
      ? clones[0]
      : clones.find(
          (repository) => branch !== null && repository.branch === branch,
        );
  return clone ? cloneKey(clone) : null;
}

/**
 * The findings of a review that count for the loop of the clone `key` (one
 * it reviewed): those on that clone, and those it cannot place on a clone
 * (to be safe). Findings on other clones, also on the context, do not.
 */
export function findingsFor(
  key: string,
  findings: ReviewFinding[],
  diff: SessionDiffResponse,
): ReviewFinding[] {
  const repositories = changedRepositories(diff);
  return findings.filter((finding) => {
    const clone = findingCloneKey(finding, repositories);
    return clone === null || clone === key;
  });
}

/** What a round did to the loop of each of its pull requests. */
export interface LoopRoundResult {
  /** Findings above `nit` on their clone: Claude fixes them. */
  fix: PullRequestRecord[];
  /** At most nits on their clone: satisfied. */
  done: PullRequestRecord[];
}

/** `owner/name#12 (round 3)`, the round as stored. */
export function loopRoundNames(pulls: PullRequestRecord[]): string {
  return pulls
    .map(
      (pull) =>
        `${pull.repositoryName}#${pull.number} (round ${pull.reviewLoopRound})`,
    )
    .join(', ');
}

/**
 * What Claude is told with the findings of a round of the loop (after the
 * usual findings message): the pull requests whose findings it fixes, and
 * those the round satisfied (only nits left on them).
 */
export function loopNote(result: LoopRoundResult, others: boolean): string {
  const notes: string[] = [];
  const all = [...result.fix, ...result.done];
  if (result.fix.length > 0) {
    notes.push(
      `This review is a round of the review loop the user turned on for ${loopRoundNames(result.fix)}. Fix the findings on ${result.fix.length === 1 ? 'its changes' : 'their changes'} that hold (low ones too), verify, commit and push. Do not call request_review: the loop reviews again by itself once your turn is over, until a review finds nothing above "nit"; then automerge merges once CI is green. If a finding needs the user's decision, call request_owner_decision with your question and end your turn: the loop waits for their answer.`,
    );
  }
  if (result.done.length > 0) {
    notes.push(
      `This review satisfies the review loop of ${loopRoundNames(result.done)}: nothing above "nit" is left on ${result.done.length === 1 ? 'its changes' : 'their changes'}. Fix the nits that fit, verify, commit and push; leave the rest and say briefly why. ${result.fix.length > 0 ? `Automerge merges ${result.done.length === 1 ? 'it' : 'each of them'} once CI is green, whatever the others' findings; while ${result.done.length === 1 ? 'it is' : 'they are'} still open, the loop's next rounds for the others see ${result.done.length === 1 ? 'it' : 'them'} again too (a finding above "nit" there reopens ${result.done.length === 1 ? 'it' : 'that one'})` : `No further review follows for ${result.done.length === 1 ? 'it' : 'them'}, and automerge merges once CI is green`}: do not call request_review or merge_pull_request for it.`,
    );
  }
  if (all.length > 0 && others) {
    notes.push(
      `Findings on other changes of the session do not count for the loop of ${loopNames(all)}; handle them as usual.`,
    );
  }
  return notes.join('\n\n');
}
