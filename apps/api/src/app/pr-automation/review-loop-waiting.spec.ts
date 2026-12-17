import type { PullRequestRecord } from '../sessions/session.repository';
import { reviewLoopWaiting } from './pr-automation.service';

const pull = (patch: Partial<PullRequestRecord>): PullRequestRecord =>
  ({
    reviewLoop: true,
    automerge: true,
    reviewLoopState: 'done',
    reviewLoopRound: 2,
    reviewLoopPaused: null,
    ...patch,
  }) as PullRequestRecord;

describe('reviewLoopWaiting', () => {
  it('lets a satisfied pull request merge unless the loop holds the session', () => {
    expect(reviewLoopWaiting(pull({}))).toBeNull();
    expect(reviewLoopWaiting(pull({}), true)).toBe(
      'the review loop looks at the changes of the turn on its findings',
    );
    expect(reviewLoopWaiting(pull({ reviewLoop: false }), true)).toBeNull();
    expect(reviewLoopWaiting(pull({ reviewLoopState: 'fix' }))).toBe(
      'review loop round 2: its findings are being fixed',
    );
  });
});
