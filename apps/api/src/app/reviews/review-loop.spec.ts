import type {
  RepositoryDiff,
  ReviewFinding,
  SessionDiffResponse,
} from '@claude-remote-manager/shared-types';
import type { PullRequestRecord } from '../sessions/session.repository';
import {
  findingCloneKey,
  findingsFor,
  loopDecision,
  loopNote,
  pullCloneKey,
} from './review-loop';
import { cloneKey } from './review-prompt';

const clone = (
  repositoryId: string,
  repository: string,
  branch: string,
): RepositoryDiff => ({
  repositoryId,
  repository,
  path: `/sessions/s/${repository}/${branch}`,
  branch,
  baseBranch: 'main',
  startCommit: null,
  comparison: null,
  headCommit: null,
  state: 'ok',
  message: null,
  files: [],
  fileCount: 1,
  additions: 1,
  deletions: 0,
});

const app = clone('r1', 'alice/app', 'claude/s');
const app2 = clone('r1', 'alice/app', 'claude/s-2');
const lib = clone('r2', 'alice/lib', 'claude/s');
const diff: SessionDiffResponse = {
  sessionId: 's',
  repositories: [app, app2, lib],
  limits: {
    maxFiles: 1000,
    maxFileLines: 3000,
    maxTotalLines: 20_000,
    maxSingleFileLines: 20_000,
  },
};

const finding = (
  repository: string | null,
  branch: string | null = null,
): ReviewFinding => ({
  severity: 'high',
  repository,
  branch,
  file: null,
  line: null,
  title: 'Wrong',
  detail: '',
});

const pull = (patch: Partial<PullRequestRecord>): PullRequestRecord =>
  ({
    id: 1,
    repositoryId: 'r1',
    repositoryName: 'alice/app',
    number: 7,
    headBranch: 'claude/s',
    reviewLoopState: 'review',
    reviewLoopRound: 0,
    reviewLoopDiff: null,
    reviewLoopPaused: null,
    automergeHeldAt: null,
    ...patch,
  }) as PullRequestRecord;

describe('review loop', () => {
  it('finds the clone of a pull request by repository and head branch', () => {
    expect(pullCloneKey(pull({}), diff)).toBe(cloneKey(app));
    expect(pullCloneKey(pull({ headBranch: 'claude/s-2' }), diff)).toBe(
      cloneKey(app2),
    );
    // Not clear among two clones; the only one of its repository.
    expect(pullCloneKey(pull({ headBranch: 'other' }), diff)).toBeNull();
    expect(
      pullCloneKey(pull({ repositoryId: 'r2', headBranch: 'other' }), diff),
    ).toBe(cloneKey(lib));
    expect(pullCloneKey(pull({ repositoryId: 'r9' }), diff)).toBeNull();
  });

  it('places findings on the clone the reviewer named', () => {
    expect(findingCloneKey(finding('alice/lib'), diff.repositories)).toBe(
      cloneKey(lib),
    );
    expect(findingCloneKey(finding('Alice/Lib'), diff.repositories)).toBe(
      cloneKey(lib),
    );
    expect(
      findingCloneKey(finding('alice/app', 'claude/s-2'), diff.repositories),
    ).toBe(cloneKey(app2));
    // As the prompt's headings name them.
    expect(
      findingCloneKey(finding('Context: alice/lib'), diff.repositories),
    ).toBe(cloneKey(lib));
    expect(
      findingCloneKey(
        finding('Context: alice/app (branch claude/s-2)'),
        diff.repositories,
      ),
    ).toBe(cloneKey(app2));
    expect(
      findingCloneKey(
        finding('alice/app (branch claude/s)'),
        diff.repositories,
      ),
    ).toBe(cloneKey(app));
    // Two clones and no branch, an unknown or no repository: unplaced.
    expect(findingCloneKey(finding('alice/app'), diff.repositories)).toBeNull();
    expect(findingCloneKey(finding('bob/x'), diff.repositories)).toBeNull();
    expect(findingCloneKey(finding(null), diff.repositories)).toBeNull();
  });

  it("counts a clone's own findings and the unplaced ones, not those of other clones", () => {
    const own = finding('alice/app', 'claude/s');
    const unplaced = finding(null);
    const other = finding('alice/lib');
    expect(findingsFor(cloneKey(app), [own, unplaced, other], diff)).toEqual([
      own,
      unplaced,
    ]);
    expect(findingsFor(cloneKey(lib), [own, unplaced, other], diff)).toEqual([
      unplaced,
      other,
    ]);
  });

  it("decides on each pull request's own clone", () => {
    const fingerprints: Record<number, string> = { 1: 'a', 2: 'b' };
    const fingerprint = (entry: PullRequestRecord) => fingerprints[entry.id];
    const fixing = [
      pull({ id: 1, reviewLoopState: 'fix', reviewLoopDiff: 'a' }),
      pull({ id: 2, reviewLoopState: 'done', reviewLoopDiff: 'x' }),
    ];
    // The satisfied one's clone changed (in the turn on the findings): a
    // round sees it.
    expect(loopDecision(fixing, fingerprint, false)).toBe('review');
    // No clone changed: a stall.
    fingerprints[2] = 'x';
    expect(loopDecision(fixing, fingerprint, false)).toBe('stall');
    fingerprints[1] = 'a2';
    expect(loopDecision(fixing, fingerprint, false)).toBe('review');
    expect(loopDecision(fixing, fingerprint, true)).toBe('wait');
    // Findings not taken up yet hold a round another one wants.
    const mixed = [
      pull({ id: 1, reviewLoopState: 'fix', reviewLoopDiff: 'a' }),
      pull({ id: 2, reviewLoopState: 'review' }),
    ];
    expect(loopDecision(mixed, fingerprint, true)).toBe('wait');
    expect(loopDecision(mixed, fingerprint, false)).toBe('review');
    expect(
      loopDecision([pull({ reviewLoopState: 'done' })], fingerprint, false),
    ).toBeNull();
  });

  it('rechecks satisfied clones after a round with findings only elsewhere', () => {
    const done = [pull({ reviewLoopState: 'done', reviewLoopDiff: 'a' })];
    const changed = () => 'b';
    const same = () => 'a';
    expect(loopDecision(done, changed, false)).toBeNull();
    expect(loopDecision(done, changed, true, true)).toBe('wait');
    expect(loopDecision(done, changed, false, true)).toBe('review');
    expect(loopDecision(done, same, false, true)).toBeNull();
  });

  it("tells Claude which pull requests' findings to fix and which are satisfied", () => {
    const note = loopNote(
      {
        fix: [pull({ reviewLoopRound: 2 })],
        done: [
          pull({
            id: 2,
            repositoryName: 'alice/lib',
            number: 3,
            reviewLoopRound: 1,
          }),
        ],
      },
      true,
    );
    expect(note).toContain(
      'the review loop the user turned on for alice/app#7 (round 2)',
    );
    expect(note).toContain(
      'satisfies the review loop of alice/lib#3 (round 1)',
    );
    expect(note).toContain(
      'Findings on other changes of the session do not count for the loop of alice/app#7, alice/lib#3',
    );
    expect(note).toContain(
      'Automerge holds it until your turn is over: if the turn changes its clone',
    );
    // Held by a recheck (findings above nit elsewhere) without a fix.
    expect(loopNote({ fix: [], done: [pull({})] }, true, true)).toContain(
      'Automerge holds it until your turn is over',
    );
    expect(loopNote({ fix: [pull({})], done: [] }, false)).not.toContain(
      'other changes',
    );
    expect(loopNote({ fix: [], done: [pull({})] }, false)).toContain(
      'No further review follows for it',
    );
  });
});
