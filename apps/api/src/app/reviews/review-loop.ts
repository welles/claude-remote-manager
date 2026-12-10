import type {
  ReviewFinding,
  ReviewLoopPhase,
} from '@claude-remote-manager/shared-types';
import type {
  PullRequestRecord,
  SessionRecord,
} from '../sessions/session.repository';

/**
 * The review loop of a session's pull requests (switch "Review loop", see
 * `PrAutomationService.update`): independent reviews repeat until one finds
 * nothing above `nit`. A loop on for several pull requests of a session is
 * one loop: the reviews are of the session's whole diff.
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

export function loopDecision(
  pulls: PullRequestRecord[],
  fingerprint: string,
  findingsPending: boolean,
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
  if (pulls.some((pull) => loopPhase(pull) === 'review')) {
    return 'review';
  }
  const fixing = pulls.filter((pull) => loopPhase(pull) === 'fix');
  if (fixing.length === 0) {
    return null;
  }
  if (findingsPending) {
    return 'wait';
  }
  return fixing.some((pull) => pull.reviewLoopDiff !== fingerprint)
    ? 'review'
    : 'stall';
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
 * What Claude is told with the findings of a round that does not satisfy
 * the loop (after the usual findings message).
 */
export function loopFixNote(names: string, round: number): string {
  return `This review is round ${round} of the review loop the user turned on for ${names}. Fix the findings that hold (low ones too), verify, commit and push the session branch. Do not call request_review: the loop reviews again by itself once your turn is over, until a review finds nothing above "nit"; then automerge merges once CI is green. If a finding needs the user's decision, call request_owner_decision with your question and end your turn: the loop waits for their answer.`;
}

/**
 * What Claude is told with the findings of a round that satisfies the
 * loop: only nits are left.
 */
export function loopDoneNote(names: string, round: number): string {
  return `This review satisfies the review loop of ${names} (round ${round}): only nits are left. Fix those that fit, verify, commit and push the session branch; leave the rest and say briefly why. No further review follows, and automerge merges once CI is green: do not call request_review or merge_pull_request for it.`;
}
