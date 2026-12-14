import { rename } from 'node:fs/promises';
import { GitHubNotConfiguredError } from '../github/github-errors';
import { WorkspaceHarness } from './testing/workspace-harness';

describe('sessions when GitHub is not reachable', () => {
  let harness: WorkspaceHarness;

  beforeEach(async () => {
    harness = new WorkspaceHarness();
    await harness.start();
  });
  afterEach(() => harness.close());

  /** A GitHub repository whose mirror was fetched once. */
  const fetchedOnce = async () => {
    const repository = await harness.addRepository('alice', 'app');
    const remote = harness.github.addRepository('alice', 'app');
    harness.repositoryRecords.update(repository.id, {
      githubRepositoryId: remote.id,
    });
    // Cloned while GitHub was there (with the owner's token).
    await harness.repositories.update(repository.id);
    expect(harness.github.tokenReads).toBe(1);
    return repository;
  };

  const startsFromMirror = async (repositoryId: string, reason: string) => {
    const session = await harness.service.create({
      prompt: 'Work',
      repositories: [{ repositoryId }],
    });
    await harness.prepared(session.id);

    expect(harness.service.get(session.id).status).toBe('running');
    const notices = harness.eventsOfType(session.id, 'notice');
    expect(notices.map((notice) => notice.text).join(' ')).toContain(
      'could not be fetched; the session starts from the state fetched',
    );
    const failed = harness
      .eventsOfType(session.id, 'prepare.progress')
      .find((event) => event.step === 'fetch' && event.state === 'failed');
    expect(failed?.message).toContain(reason);
    expect(harness.repositoryRecords.require(repositoryId).lastError).toContain(
      reason,
    );
  };

  it('start from the mirror fetched before, with a warning', async () => {
    const repository = await fetchedOnce();
    // The remote is gone (stands in for an unreachable github.com).
    await rename(repository.origin, `${repository.origin}-gone`);
    await startsFromMirror(repository.id, 'Could not read from remote');
  });

  it('start from the mirror when `gh` gives no token', async () => {
    const repository = await fetchedOnce();
    harness.github.tokens.invalidate();
    harness.github.tokenError = new GitHubNotConfiguredError(
      '`gh auth token` failed (not logged in)',
    );
    await startsFromMirror(repository.id, 'not logged in');
  });
});
