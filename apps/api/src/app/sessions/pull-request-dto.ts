import type {
  AutofixTrigger,
  PullRequestDto,
  ReviewLoopPhase,
} from '@claude-remote-manager/shared-types';
import type { PullRequestRecord } from './session.repository';

export function pullRequestDto(pull: PullRequestRecord): PullRequestDto {
  return {
    id: pull.id,
    repositoryId: pull.repositoryId,
    repository: pull.repositoryName,
    number: pull.number,
    url: pull.url,
    title: pull.title,
    state: pull.state,
    draft: pull.draft,
    headBranch: pull.headBranch,
    baseBranch: pull.baseBranch,
    createdBy: pull.createdBy,
    openedAt: pull.openedAt.toISOString(),
    closedAt: pull.closedAt?.toISOString() ?? null,
    mergedAt: pull.mergedAt?.toISOString() ?? null,
    syncedAt: pull.syncedAt.toISOString(),
    automation: {
      autofix: pull.autofix,
      autoclose: pull.autoclose,
      automerge: {
        enabled: pull.automerge,
        held: pull.automergeHeldAt
          ? {
              since: pull.automergeHeldAt.toISOString(),
              reason: pull.automergeHoldReason ?? '',
            }
          : null,
        failure:
          pull.automergeFailedSha && pull.automergeFailedSha === pull.headSha
            ? pull.automergeFailure
            : null,
        waiting: pull.automergeWaiting,
      },
      reviewLoop: {
        enabled: pull.reviewLoop && pull.automerge,
        phase:
          pull.reviewLoop && pull.automerge
            ? ((pull.reviewLoopState as ReviewLoopPhase | null) ?? 'review')
            : null,
        round: pull.reviewLoopRound,
        paused:
          pull.reviewLoop && pull.automerge ? pull.reviewLoopPaused : null,
      },
      running: pull.autofixRunning,
      lastRunAt: pull.autofixLastRunAt?.toISOString() ?? null,
      lastTrigger: (pull.autofixLastTrigger as AutofixTrigger | null) ?? null,
    },
    checks: pull.checks ?? null,
    mergeQueue:
      pull.mergeQueuedSha &&
      pull.mergeQueuedSha === pull.headSha &&
      pull.state === 'open'
        ? {
            since: (pull.mergeQueuedAt ?? pull.syncedAt).toISOString(),
            position: pull.mergeQueuePosition,
            state: pull.mergeQueueState,
          }
        : null,
    mergeConflict: pull.state === 'open' ? pull.mergeConflict : null,
  };
}
