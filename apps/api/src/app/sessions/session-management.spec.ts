import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CleanupChoice,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { commitFile, git } from '../git/testing/git-fixtures';
import {
  IncompleteRemovalError,
  WorkspaceEntries,
} from '../workspaces/workspace-entries';
import { WorkspaceHarness } from '../workspaces/testing/workspace-harness';
import { SessionManagementService } from './session-management.service';
import { SessionRemoteBranches } from './session-remote-branches';
import { SessionEventRepository } from './session-event.repository';
import { resultMessage, waitFor } from './testing/fake-agent';
import { UsageRepository } from './usage.repository';

describe('SessionManagementService', () => {
  let harness: WorkspaceHarness;
  let management: SessionManagementService;
  let repository: { id: string; origin: string; localPath: string };
  const previousConfigDir = process.env['CLAUDE_CONFIG_DIR'];

  beforeEach(async () => {
    harness = new WorkspaceHarness();
    await harness.start();
    process.env['CLAUDE_CONFIG_DIR'] = join(harness.dir, 'claude');
    repository = await harness.addRepository('acme', 'app');
    management = new SessionManagementService(
      harness.config,
      harness.db,
      harness.service,
      harness.sessions,
      harness.repositoryRecords,
      harness.sessionGit,
      harness.git,
      new WorkspaceEntries(harness.config),
      new UsageRepository(harness.db),
      harness.transcripts,
      new SessionRemoteBranches(
        harness.repositories,
        harness.repositoryRecords,
        harness.credentials,
        harness.git,
        harness.github.service,
        harness.sessions,
      ),
      undefined,
      harness.shownFiles,
      undefined,
      undefined,
      harness.secrets,
    );
  });

  afterEach(async () => {
    process.env['CLAUDE_CONFIG_DIR'] = previousConfigDir;
    if (previousConfigDir === undefined) {
      delete process.env['CLAUDE_CONFIG_DIR'];
    }
    await harness.close();
  });

  /** A session whose first turn ended (it waits for a message). */
  const idleSession = async (
    request: Record<string, unknown> = {
      repositories: [{ repositoryId: repository.id }],
    },
  ): Promise<SessionDto> => {
    const created = await harness.service.create({
      prompt: 'Work',
      title: 'Some work',
      ...request,
    });
    await harness.prepared(created.id);
    harness.runner.last.emit(resultMessage(10, 0.01));
    await waitFor(
      () => harness.service.get(created.id).waitingFor === 'message',
    );
    return harness.service.get(created.id);
  };

  const endedSession = async (request?: Record<string, unknown>) => {
    const session = await idleSession(request);
    await harness.service.end(session.id);
    return harness.service.get(session.id);
  };

  const cleanup = (sessionId: string, ...choices: CleanupChoice[]) =>
    management.cleanup(sessionId, { directories: choices });

  describe('cleanup', () => {
    it('pushes the session branch, removes the clone and says the session cannot continue', async () => {
      const session = await endedSession();
      const commit = await commitFile(session.cwd, 'work.txt', 'w');

      const preview = await management.cleanupPreview(session.id);
      expect(preview.blocked).toBeNull();
      expect(preview.directories).toEqual([
        expect.objectContaining({
          position: 0,
          name: 'acme/app',
          actions: ['push', 'discard', 'keep'],
          hasCommits: true,
          loss: expect.objectContaining({ clean: false, unpushedCount: 1 }),
          // After the push nothing would be left.
          lossAfterIntegration: expect.objectContaining({ clean: true }),
        }),
      ]);

      const result = await cleanup(session.id, { position: 0, action: 'push' });
      expect(result.outcomes).toEqual([
        expect.objectContaining({ result: 'removed', action: 'push' }),
      ]);
      expect(
        await git(repository.origin, 'rev-parse', `claude/${session.slug}`),
      ).toBe(commit);
      expect(existsSync(session.cwd)).toBe(false);
      expect(
        existsSync(join(harness.config.sessionsDir, session.slug ?? '')),
      ).toBe(false);
      expect(result.session.directories[0].state).toBe('removed');
      await expect(
        harness.service.send(session.id, { text: 'more' }),
      ).rejects.toThrow('not available');
      const notice = new SessionEventRepository(harness.db)
        .list(session.id)
        .map(({ event }) => event)
        .find(
          (event) =>
            event.type === 'notice' && event.text.startsWith('Cleanup'),
        );
      expect(notice).toMatchObject({
        text: expect.stringContaining('no longer continued'),
      });
    });

    it('keeps a clone that would still lose uncommitted work after the push', async () => {
      const session = await endedSession();
      await commitFile(session.cwd, 'work.txt', 'w');
      await writeFile(join(session.cwd, 'draft.txt'), 'not committed');

      const preview = await management.cleanupPreview(session.id);
      expect(preview.directories[0].lossAfterIntegration).toMatchObject({
        files: ['draft.txt'],
        unpushedCount: 0,
      });
      const kept = await cleanup(session.id, { position: 0, action: 'push' });
      expect(kept.outcomes[0]).toMatchObject({ result: 'kept' });
      expect(kept.outcomes[0].message).toContain('1 uncommitted file');
      expect(existsSync(join(session.cwd, 'draft.txt'))).toBe(true);

      const removed = await cleanup(session.id, {
        position: 0,
        action: 'push',
        acceptLoss: true,
      });
      expect(removed.outcomes[0]).toMatchObject({ result: 'removed' });
      expect(existsSync(session.cwd)).toBe(false);
    });

    it('counts a clone as removed when deleting it left files, with a warning', async () => {
      const session = await endedSession();
      const spy = jest
        .spyOn(WorkspaceEntries.prototype, 'remove')
        .mockRejectedValue(
          new IncompleteRemovalError(
            `${session.cwd} could not be removed completely: Directory not empty`,
          ),
        );
      let result: Awaited<ReturnType<typeof cleanup>>;
      try {
        result = await cleanup(session.id, { position: 0, action: 'discard' });
      } finally {
        spy.mockRestore();
      }

      expect(result.outcomes[0]).toMatchObject({
        result: 'removed',
        message: expect.stringContaining('files were left over'),
      });
      expect(result.session.directories[0].state).toBe('removed');
      const notice = new SessionEventRepository(harness.db)
        .list(session.id)
        .map(({ event }) => event)
        .find(
          (event) =>
            event.type === 'notice' && event.text.startsWith('Cleanup'),
        );
      expect(notice).toMatchObject({
        level: 'warning',
        text: expect.stringContaining('no longer continued'),
      });
    });

    it('discards a dirty clone only after the loss was accepted', async () => {
      const session = await endedSession();
      await commitFile(session.cwd, 'work.txt', 'w');
      await git(session.cwd, 'stash', 'list');
      await writeFile(join(session.cwd, 'scratch.txt'), 'x');
      await git(session.cwd, 'stash', 'push', '--include-untracked', '--quiet');

      const refused = await cleanup(session.id, {
        position: 0,
        action: 'discard',
      });
      expect(refused.outcomes[0].result).toBe('kept');
      expect(refused.outcomes[0].message).toMatch(
        /1 commit not on the remote, 1 stash entry/,
      );
      expect(existsSync(session.cwd)).toBe(true);

      const done = await cleanup(session.id, {
        position: 0,
        action: 'discard',
        acceptLoss: true,
      });
      expect(done.outcomes[0].result).toBe('removed');
      expect(existsSync(session.cwd)).toBe(false);
    });

    it('fast-forwards the base branch of a local project', async () => {
      const session = await endedSession({ newProject: { name: 'tool' } });
      const project = session.directories[0];
      expect(
        (await management.cleanupPreview(session.id)).directories[0].actions,
      ).toEqual(['merge', 'discard', 'keep']);
      const commit = await commitFile(project.path, 'tool.txt', 'v1');

      const result = await cleanup(session.id, {
        position: 0,
        action: 'merge',
      });
      expect(result.outcomes[0]).toMatchObject({ result: 'removed' });
      const mirror = harness.repositoryRecords.require(
        project.repository?.id ?? '',
      ).localPath;
      expect(await git(mirror, 'rev-parse', 'refs/heads/main')).toBe(commit);
      expect(existsSync(project.path)).toBe(false);
    });

    it('keeps the clone when the base branch moved on', async () => {
      const first = await endedSession({ newProject: { name: 'tool' } });
      const repositoryId = first.directories[0].repository?.id ?? '';
      const second = await endedSession({
        repositories: [{ repositoryId }],
      });
      await commitFile(first.cwd, 'a.txt', 'a');
      await commitFile(second.cwd, 'b.txt', 'b');
      await cleanup(first.id, { position: 0, action: 'merge' });

      const result = await cleanup(second.id, { position: 0, action: 'merge' });
      expect(result.outcomes[0].result).toBe('failed');
      expect(result.outcomes[0].message).toContain(
        'merge main into the session branch first',
      );
      expect(existsSync(join(second.cwd, 'b.txt'))).toBe(true);
    });

    it('refuses while a turn runs and before the session ended', async () => {
      const session = await idleSession();
      await harness.service.send(session.id, { text: 'go on' });
      await expect(
        cleanup(session.id, { position: 0, action: 'discard' }),
      ).rejects.toThrow('stop it first');
      harness.runner.last.emit(resultMessage(20, 0.02));
      await waitFor(
        () => harness.service.get(session.id).waitingFor === 'message',
      );
      await expect(
        cleanup(session.id, { position: 0, action: 'discard' }),
      ).rejects.toThrow('End the session');
      const preview = await management.cleanupPreview(session.id);
      expect(preview.blocked).toContain('End the session');
      expect(preview.archiveBlocked).toBeNull();
    });

    it('never deletes outside the session when the database points elsewhere', async () => {
      const session = await endedSession();
      const outside = join(harness.dir, 'precious');
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep.txt'), 'keep');
      harness.db.$client
        .prepare('UPDATE session_directories SET path = ? WHERE session_id = ?')
        .run(outside, session.id);

      const result = await cleanup(session.id, {
        position: 0,
        action: 'discard',
        acceptLoss: true,
      });
      expect(result.outcomes[0].result).toBe('failed');
      expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    });

    it('cleans up a scratch directory, showing its files first', async () => {
      const session = await endedSession({ scratch: true });
      await writeFile(join(session.cwd, 'notes.md'), '# notes');
      const preview = await management.cleanupPreview(session.id);
      expect(preview.directories[0]).toMatchObject({
        kind: 'scratch',
        actions: ['discard', 'keep'],
        loss: { files: ['notes.md'], fileCount: 1, clean: false },
      });
      const result = await cleanup(session.id, {
        position: 0,
        action: 'discard',
        acceptLoss: true,
      });
      expect(result.outcomes[0].result).toBe('removed');
      expect(existsSync(session.cwd)).toBe(false);
    });

    it('validates the choices', async () => {
      const session = await endedSession();
      for (const body of [
        {},
        { directories: 'all' },
        { directories: [{ position: -1, action: 'discard' }] },
        { directories: [{ position: 0, action: 'burn' }] },
        {
          directories: [
            { position: 0, action: 'keep' },
            { position: 0, action: 'discard' },
          ],
        },
      ]) {
        await expect(management.cleanup(session.id, body)).rejects.toThrow();
      }
      expect(existsSync(session.cwd)).toBe(true);
    });
  });

  describe('deleting an app-wide secret', () => {
    const VALUE = 'sk_live_abcdef123';
    /** An ended session that received API_TOKEN and has it in its history. */
    const withGrant = async () => {
      const session = await endedSession();
      const secret =
        harness.secrets.byName('API_TOKEN') ??
        harness.secrets.create({ name: 'API_TOKEN', value: VALUE });
      harness.secrets.grant(session.id, secret.id, true);
      const engineId = 'engine-session';
      harness.transcripts.transcripts.set(engineId, [
        {
          type: 'user',
          uuid: 'u1',
          session_id: engineId,
          parent_tool_use_id: null,
          message: { role: 'user', content: `Use ${VALUE}` },
        } as never,
      ]);
      harness.sessions.update(session.id, {
        sdkSessionId: engineId,
        title: `Try ${VALUE}`,
        lastError: `failed with ${VALUE}`,
      });
      new SessionEventRepository(harness.db).add(
        session.id,
        { type: 'notice', level: 'info', text: `Saw ${VALUE}` },
        { uuid: null, userId: null },
      );
      return { session, secretId: secret.id, engineId };
    };

    it('is refused while a session that received it is not archived', async () => {
      const { secretId, engineId } = await withGrant();
      await expect(management.deleteSecret(secretId)).rejects.toThrow(
        'archive or delete it first',
      );
      expect(harness.secrets.byId(secretId)).toBeDefined();
      expect(
        JSON.stringify(harness.transcripts.transcripts.get(engineId)),
      ).toContain(VALUE);
    });

    it('removes the value from everything kept of archived sessions', async () => {
      const { session, secretId, engineId } = await withGrant();
      await management.archive(session.id, {});
      const updatedAt = new Date('2026-01-01T00:00:00Z');
      harness.sessions.update(session.id, {}, updatedAt);
      const masked = jest.fn();
      harness.service.historyMasked = masked;
      await management.deleteSecret(secretId);

      expect(harness.secrets.list()).toEqual([]);
      expect(masked).toHaveBeenCalledWith(session.id, expect.any(Function));
      expect(
        JSON.stringify(harness.transcripts.transcripts.get(engineId)),
      ).toContain('Use ***');
      const stored = JSON.stringify(
        new SessionEventRepository(harness.db).list(session.id),
      );
      expect(stored).toContain('Saw ***');
      expect(stored).not.toContain(VALUE);
      expect(harness.sessions.require(session.id)).toMatchObject({
        title: 'Try ***',
        lastError: 'failed with ***',
      });
      expect(harness.sessions.require(session.id).updatedAt.getTime()).toBe(
        updatedAt.getTime(),
      );
      // Hidden without the secret, too.
      const { events } = await harness.service.historyEvents(session.id);
      const history = JSON.stringify(events);
      expect(history).toContain('Use ***');
      expect(history).not.toContain(VALUE);
    });

    it('removes the value from transcripts under earlier engine IDs too', async () => {
      const { session, secretId } = await withGrant();
      new UsageRepository(harness.db).record(session.id, 'earlier-id', {
        haiku: {
          inputTokens: 1,
          outputTokens: 1,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          costUsd: 0,
        },
      });
      harness.transcripts.transcripts.set('earlier-id', [
        { type: 'user', uuid: 'u0', message: { content: VALUE } } as never,
      ]);
      await management.archive(session.id, {});
      await management.deleteSecret(secretId);
      expect(
        JSON.stringify(harness.transcripts.transcripts.get('earlier-id')),
      ).not.toContain(VALUE);
    });

    it('masks a history whose reading began before the deletion', async () => {
      const { session, secretId } = await withGrant();
      await management.archive(session.id, {});
      const read = harness.transcripts.read.bind(harness.transcripts);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      jest
        .spyOn(harness.transcripts, 'read')
        .mockImplementationOnce(async (id, cwd) => {
          const entries = await read(id, cwd);
          await held;
          return entries;
        });
      const history = harness.service.historyEvents(session.id);
      const deleted = management.deleteSecret(secretId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(harness.secrets.byId(secretId)).toBeDefined();
      release();
      const events = JSON.stringify((await history).events);
      expect(events).toContain('Use ***');
      expect(events).not.toContain(VALUE);
      await deleted;
      expect(harness.secrets.list()).toEqual([]);
    });

    it('is refused when a session was archived while it waited', async () => {
      const { session, secretId } = await withGrant();
      await management.archive(session.id, {});
      const other = await endedSession();
      let second: Promise<void> | undefined;
      harness.transcripts.onScrub = async () => {
        harness.transcripts.onScrub = () => undefined;
        // Waits for the lock with a plan that lacks the other session.
        second = management.deleteSecret(secretId);
        second.catch(() => undefined);
        harness.secrets.grant(other.id, secretId, false);
        harness.service.setArchived(other.id, new Date());
      };
      await expect(management.deleteSecret(secretId)).rejects.toThrow(
        'meanwhile',
      );
      await expect(second).rejects.toThrow('used meanwhile; try again');
      await management.deleteSecret(secretId);
      expect(harness.secrets.list()).toEqual([]);
    });

    it('keeps the secret when a transcript cannot be rewritten', async () => {
      const { session, secretId } = await withGrant();
      await management.archive(session.id, {});
      harness.transcripts.scrubFailing = true;
      await expect(management.deleteSecret(secretId)).rejects.toThrow(
        /The secret was kept.*read-only/,
      );
      expect(harness.secrets.get(secretId).sessions).toHaveLength(1);
      harness.transcripts.scrubFailing = false;
      await management.deleteSecret(secretId);
      expect(harness.secrets.list()).toEqual([]);
    });

    it('unarchives a session only after the deletion', async () => {
      const { session, secretId } = await withGrant();
      await management.archive(session.id, {});
      let unarchived: Promise<SessionDto> | undefined;
      harness.transcripts.onScrub = () => {
        unarchived ??= management.unarchive(session.id);
      };
      await management.deleteSecret(secretId);
      expect(harness.secrets.list()).toEqual([]);
      expect((await unarchived)?.archivedAt).toBeNull();
    });

    it('is refused when another session received it or it changed meanwhile', async () => {
      const { session, secretId } = await withGrant();
      await management.archive(session.id, {});
      const other = await endedSession();
      harness.transcripts.onScrub = () =>
        harness.secrets.grant(other.id, secretId, false);
      await expect(management.deleteSecret(secretId)).rejects.toThrow(
        'archive or delete it first',
      );
      await management.archive(other.id, {});
      harness.transcripts.onScrub = async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        harness.secrets.update(secretId, {
          name: 'API_TOKEN',
          value: 'another-value',
        });
      };
      await expect(management.deleteSecret(secretId)).rejects.toThrow(
        'changed or was used meanwhile',
      );
      expect(harness.secrets.byId(secretId)).toBeDefined();
    });
  });

  describe("the session's own secrets", () => {
    const VALUE = 'only-in-this-session';
    const withSecret = async () => {
      const session = await endedSession();
      harness.secrets.own.store(session.id, {
        name: 'API_TOKEN',
        description: null,
        origin: 'user',
        value: VALUE,
      });
      return session;
    };
    const discard = { position: 0, action: 'discard' as const };
    const idsOf = (sessionId: string) =>
      harness.secrets.own.list(sessionId).map((secret) => secret.id);

    it('are not lost when they came after the list was read', async () => {
      const session = await withSecret();
      const listed = idsOf(session.id);
      harness.secrets.own.store(session.id, {
        name: 'SIGNING_KEY',
        description: null,
        origin: 'agent',
        value: 'handed-over-later',
      });
      const request = { directories: [discard], acceptSecretLoss: listed };
      await expect(management.cleanup(session.id, request)).rejects.toThrow(
        'lost: SIGNING_KEY;',
      );
      await expect(
        management.delete(session.id, {
          confirm: true,
          acceptSecretLoss: listed,
        }),
      ).rejects.toThrow('SIGNING_KEY');
      expect(idsOf(session.id)).toHaveLength(2);
    });

    it('need no confirmation for a directory the session does not need', async () => {
      const session = await withSecret();
      harness.sessions.updateDirectory(session.id, 0, {
        additionState: 'failed',
      });
      const preview = await management.cleanupPreview(session.id);
      expect(preview.directories[0].needed).toBe(false);
      const result = await cleanup(session.id, discard);
      expect(result.outcomes[0].result).toBe('removed');
      expect(result.session.secrets).toHaveLength(1);
    });

    it('are removed by a cleanup only after accepting it, and stay masked', async () => {
      const session = await withSecret();
      const preview = await management.cleanupPreview(session.id);
      expect(preview.secrets).toMatchObject([{ name: 'API_TOKEN' }]);
      expect(preview.unusable).toBe(false);
      await expect(cleanup(session.id, discard)).rejects.toThrow('API_TOKEN');
      expect(existsSync(session.cwd)).toBe(true);

      const result = await management.cleanup(session.id, {
        directories: [discard],
        acceptSecretLoss: idsOf(session.id),
      });
      expect(result.session.secrets).toEqual([]);
      expect(harness.secrets.own.byName(session.id, 'API_TOKEN')).toBe(
        undefined,
      );
      expect(harness.secrets.masker(session.id).text(`x ${VALUE}`)).toBe(
        'x ***',
      );
    });

    it('stay while the session can be continued', async () => {
      const session = await withSecret();
      const archived = await management.archive(session.id, {});
      expect(archived.session.secrets).toHaveLength(1);
      await management.unarchive(session.id);

      // Accepted, but the clone is kept for its work: nothing is removed.
      await writeFile(join(session.cwd, 'draft.txt'), 'not committed');
      const kept = await management.cleanup(session.id, {
        directories: [discard],
        acceptSecretLoss: idsOf(session.id),
      });
      expect(kept.outcomes[0].result).toBe('kept');
      expect(kept.session.secrets).toHaveLength(1);
    });

    it('survive clones removed otherwise until archiving is confirmed', async () => {
      const session = await withSecret();
      harness.sessions.updateDirectory(session.id, 0, { state: 'removed' });
      expect(harness.service.get(session.id).secrets).toHaveLength(1);
      expect((await management.cleanupPreview(session.id)).unusable).toBe(true);
      await expect(management.archive(session.id, {})).rejects.toThrow(
        'API_TOKEN',
      );
      const { session: archived } = await management.archive(session.id, {
        acceptSecretLoss: idsOf(session.id),
      });
      expect(archived.secrets).toEqual([]);
    });

    it('need no confirmation when kept as app-wide secrets', async () => {
      const session = await withSecret();
      harness.secrets.keepOwn(
        session.id,
        harness.secrets.own.list(session.id)[0].id,
        { name: 'KEPT' },
      );
      const result = await cleanup(session.id, discard);
      expect(result.outcomes[0].result).toBe('removed');
      expect(harness.secrets.byName('KEPT')).toBeDefined();
    });

    it('go with a deleted session, after accepting it', async () => {
      const session = await withSecret();
      expect(
        (await management.deletionPreview(session.id)).secrets,
      ).toHaveLength(1);
      await expect(
        management.delete(session.id, { confirm: true }),
      ).rejects.toThrow('API_TOKEN');
      await management.delete(session.id, {
        confirm: true,
        acceptSecretLoss: idsOf(session.id),
      });
      expect(harness.secrets.own.ids(session.id)).toEqual([]);
    });
  });

  describe('archive', () => {
    it('ends, cleans up and hides the session; unarchive shows it again', async () => {
      const session = await idleSession();
      const result = await management.archive(session.id, {
        cleanup: [{ position: 0, action: 'discard' }],
      });
      expect(result.session).toMatchObject({
        status: 'finished',
        archivedAt: expect.any(String),
      });
      expect(result.outcomes[0].result).toBe('removed');
      expect(harness.service.list().map((entry) => entry.id)).not.toContain(
        session.id,
      );
      expect(harness.service.list('only').map((entry) => entry.id)).toEqual([
        session.id,
      ]);
      await expect(
        harness.service.send(session.id, { text: 'x' }),
      ).rejects.toThrow('archived');
      await expect(management.archive(session.id, {})).rejects.toThrow(
        'archived already',
      );

      expect((await management.unarchive(session.id)).archivedAt).toBeNull();
      expect(harness.service.list().map((entry) => entry.id)).toContain(
        session.id,
      );
    });

    it('keeps everything without cleanup choices, and the session can continue after unarchiving', async () => {
      const session = await idleSession();
      await management.archive(session.id, {});
      expect(existsSync(session.cwd)).toBe(true);
      await management.unarchive(session.id);
      await harness.service.send(session.id, { text: 'continue' });
      expect(harness.service.get(session.id).status).toBe('running');
      await waitFor(() => harness.runner.runs.length === 2);
    });
  });

  describe('remote branches', () => {
    const onOrigin = async (branch: string) =>
      (await git(repository.origin, 'branch', '--list', branch)).trim() !== '';

    /** An ended session whose branch has one commit pushed to the remote. */
    const pushedSession = async () => {
      const session = await endedSession();
      const commit = await commitFile(session.cwd, 'work.txt', 'w');
      await harness.sessionGit.push(session.id, repository.id);
      return { session, commit, branch: `claude/${session.slug}` };
    };

    /** Registers the repository as one from (fake) GitHub. */
    const fromGitHub = () => {
      const remote = harness.github.addRepository('acme', 'app');
      harness.repositoryRecords.update(repository.id, {
        githubRepositoryId: remote.id,
      });
      return remote;
    };

    const pull = (
      remoteId: number,
      head: string,
      headSha: string,
      state: 'open' | 'merged',
    ) =>
      harness.github.pulls.push({
        number: harness.github.pulls.length + 1,
        repositoryId: remoteId,
        title: 'Work',
        body: '',
        head,
        base: 'main',
        draft: false,
        state: state === 'open' ? 'open' : 'closed',
        merged: state === 'merged',
        createdAt: new Date().toISOString(),
        headSha,
      });

    it('lists no branch that is not on the remote', async () => {
      const session = await endedSession();
      await commitFile(session.cwd, 'work.txt', 'w');
      expect(
        (await management.cleanupPreview(session.id)).remoteBranches,
      ).toEqual([]);
    });

    it('deletes a branch with commits no other branch has only after the loss was accepted', async () => {
      const { session, commit, branch } = await pushedSession();
      expect(
        (await management.cleanupPreview(session.id)).remoteBranches,
      ).toEqual([
        {
          position: 0,
          name: 'acme/app',
          branch,
          commit,
          unmergedCount: 1,
          mergedBy: null,
          pullRequestsChecked: false,
          safe: false,
          blocked: null,
          error: null,
        },
      ]);

      const kept = await management.cleanup(session.id, {
        directories: [],
        remoteBranches: [{ position: 0 }],
      });
      expect(kept.remoteBranches[0]).toMatchObject({
        result: 'kept',
        message: expect.stringContaining('1 commit no other branch has'),
      });
      expect(await onOrigin(branch)).toBe(true);

      const deleted = await management.cleanup(session.id, {
        directories: [],
        remoteBranches: [{ position: 0, acceptLoss: true }],
      });
      expect(deleted.remoteBranches[0]).toMatchObject({
        result: 'deleted',
        message: expect.stringContaining('lost 1 commit'),
      });
      expect(await onOrigin(branch)).toBe(false);
      // The kept clone counts its commit as not on the remote again.
      const after = await management.cleanupPreview(session.id);
      expect(after.remoteBranches).toEqual([]);
      expect(after.directories[0].loss).toMatchObject({ unpushedCount: 1 });
    });

    it('offers a merged branch as safe and deletes it when archiving, also after its clone was removed', async () => {
      fromGitHub();
      const { session, commit, branch } = await pushedSession();
      await git(repository.origin, 'update-ref', 'refs/heads/main', commit);
      await management.cleanup(session.id, {
        directories: [{ position: 0, action: 'discard' }],
      });

      const preview = await management.cleanupPreview(session.id);
      expect(preview.directories).toEqual([]);
      expect(preview.remoteBranches).toEqual([
        expect.objectContaining({ branch, unmergedCount: 0, safe: true }),
      ]);
      const result = await management.archive(session.id, {
        remoteBranches: [{ position: 0 }],
      });
      expect(result.remoteBranches).toEqual([
        expect.objectContaining({ result: 'deleted', branch }),
      ]);
      expect(await onOrigin(branch)).toBe(false);
      expect(await git(repository.origin, 'rev-parse', 'main')).toBe(commit);
    });

    it('discards the clone and deletes the merged branch in one step; without GitHub it is not offered checked', async () => {
      const { session, commit, branch } = await pushedSession();
      await git(repository.origin, 'update-ref', 'refs/heads/main', commit);
      // Open pull (merge) requests elsewhere are unknown.
      expect(
        (await management.cleanupPreview(session.id)).remoteBranches[0],
      ).toMatchObject({
        unmergedCount: 0,
        pullRequestsChecked: false,
        safe: false,
      });
      const result = await management.archive(session.id, {
        cleanup: [{ position: 0, action: 'discard' }],
        remoteBranches: [{ position: 0 }],
      });
      expect(result.outcomes[0].result).toBe('removed');
      expect(result.remoteBranches[0].result).toBe('deleted');
      expect(await onOrigin(branch)).toBe(false);
      expect(existsSync(session.cwd)).toBe(false);
    });

    it('reports a branch that could not be checked as failed and keeps it', async () => {
      const { session, branch } = await pushedSession();
      harness.repositoryRecords.update(repository.id, {
        cloneUrl: join(harness.dir, 'missing-origin'),
      });
      const preview = await management.cleanupPreview(session.id);
      expect(preview.remoteBranches[0]).toMatchObject({
        safe: false,
        error: expect.stringContaining('could not be read'),
      });
      const result = await management.cleanup(session.id, {
        directories: [],
        remoteBranches: [{ position: 0, acceptLoss: true }],
      });
      expect(result.remoteBranches[0].result).toBe('failed');
      expect(await onOrigin(branch)).toBe(true);
    });

    it('counts a branch merged by a pull request (squash) as safe, and never deletes one with an open pull request', async () => {
      const remote = fromGitHub();
      const { session, commit, branch } = await pushedSession();
      pull(remote.id, branch, commit, 'merged');
      expect(
        (await management.cleanupPreview(session.id)).remoteBranches[0],
      ).toMatchObject({ unmergedCount: 0, mergedBy: 1, safe: true });

      pull(remote.id, branch, commit, 'open');
      const blocked = (await management.cleanupPreview(session.id))
        .remoteBranches[0];
      expect(blocked.safe).toBe(false);
      expect(blocked.blocked).toContain('#2 is open');
      const kept = await management.cleanup(session.id, {
        directories: [],
        remoteBranches: [{ position: 0, acceptLoss: true }],
      });
      expect(kept.remoteBranches[0].result).toBe('kept');
      expect(await onOrigin(branch)).toBe(true);
    });

    it('never deletes a branch that an open pull request targets as its base', async () => {
      const remote = fromGitHub();
      const { session, commit, branch } = await pushedSession();
      // Merged itself, but another session's pull request builds on it.
      await git(repository.origin, 'update-ref', 'refs/heads/main', commit);
      harness.github.pulls.push({
        number: 7,
        repositoryId: remote.id,
        title: 'Follow-up',
        body: '',
        head: 'claude/other',
        base: branch,
        draft: false,
        state: 'open',
        merged: false,
        createdAt: new Date().toISOString(),
        headSha: 'b'.repeat(40),
      });
      const preview = (await management.cleanupPreview(session.id))
        .remoteBranches[0];
      expect(preview).toMatchObject({ unmergedCount: 0, safe: false });
      expect(preview.blocked).toContain('#7 is open from or into this branch');
      const kept = await management.cleanup(session.id, {
        directories: [],
        remoteBranches: [{ position: 0 }],
      });
      expect(kept.remoteBranches[0].result).toBe('kept');
      expect(await onOrigin(branch)).toBe(true);
    });

    it('leaves a branch alone that moved since it was checked', async () => {
      const { commit, branch } = await pushedSession();
      // Someone pushes on top after the check.
      const other = join(harness.dir, 'other');
      await git(harness.dir, 'clone', '--quiet', repository.origin, other);
      await git(other, 'checkout', '--quiet', branch);
      const moved = await commitFile(other, 'more.txt', 'm');
      await git(other, 'push', '--quiet', 'origin', branch);
      await expect(
        harness.git.deleteRemoteBranch(
          repository.localPath,
          branch,
          commit,
          async () => null,
        ),
      ).rejects.toThrow();
      expect(await git(repository.origin, 'rev-parse', branch)).toBe(moved);
    });

    it('refuses pushing and deleting the same branch at once', async () => {
      const { session } = await pushedSession();
      await expect(
        management.cleanup(session.id, {
          directories: [{ position: 0, action: 'push' }],
          remoteBranches: [{ position: 0 }],
        }),
      ).rejects.toThrow('pushed and deleted');
      await expect(
        management.cleanup(session.id, {
          directories: [],
          remoteBranches: [{ position: 'x' }],
        }),
      ).rejects.toThrow('position');
    });
  });

  describe('delete', () => {
    it('is refused for a session that is not ended or archived', async () => {
      const session = await idleSession();
      expect((await management.deletionPreview(session.id)).blocked).toContain(
        'end or archive',
      );
      await expect(
        management.delete(session.id, { confirm: true }),
      ).rejects.toThrow('end or archive');
    });

    it('needs the loss accepted, then removes everything but the usage', async () => {
      const session = await endedSession();
      await writeFile(join(session.cwd, 'draft.txt'), 'x');
      const claude = join(harness.dir, 'claude');
      const transcript = join(
        claude,
        'projects',
        'some-project',
        `${session.id}.jsonl`,
      );
      mkdirSync(join(claude, 'projects', 'some-project'), { recursive: true });
      writeFileSync(transcript, '{}\n');
      mkdirSync(join(claude, 'file-history', session.id), { recursive: true });

      const preview = await management.deletionPreview(session.id);
      expect(preview).toMatchObject({
        blocked: null,
        directories: [expect.objectContaining({ name: 'acme/app' })],
        usage: expect.objectContaining({ costUsd: 0.01 }),
      });
      await expect(management.delete(session.id, {})).rejects.toThrow(
        'confirm',
      );
      await expect(
        management.delete(session.id, { confirm: true }),
      ).rejects.toThrow('would lose work in acme/app');
      expect(existsSync(session.cwd)).toBe(true);

      const deleted: string[] = [];
      harness.service.deletions$.subscribe((id) => deleted.push(id));
      await management.delete(session.id, { confirm: true, acceptLoss: true });
      expect(deleted).toEqual([session.id]);
      expect(existsSync(session.cwd)).toBe(false);
      expect(existsSync(transcript)).toBe(false);
      expect(existsSync(join(claude, 'file-history', session.id))).toBe(false);
      expect(harness.sessions.get(session.id)).toBeUndefined();
      expect(() => harness.service.get(session.id)).toThrow('not found');
      expect(
        harness.db.$client
          .prepare('SELECT title, repositories FROM deleted_sessions')
          .all(),
      ).toEqual([{ title: 'Some work', repositories: '["acme/app"]' }]);
      expect(
        harness.db.$client
          .prepare(
            'SELECT count(*) AS n FROM usage_records WHERE session_id = ?',
          )
          .get(session.id),
      ).toEqual({ n: 1 });
    });

    it('refuses a session that is no longer archived with onlyArchived', async () => {
      const session = await idleSession();
      await management.archive(session.id, {});
      management.unarchive(session.id);
      const request = { confirm: true, onlyArchived: true, acceptLoss: true };
      await expect(management.delete(session.id, request)).rejects.toThrow(
        'not archived any more',
      );
      expect(harness.sessions.get(session.id)).toBeDefined();
      await management.archive(session.id, {});
      await management.delete(session.id, request);
      expect(harness.sessions.get(session.id)).toBeUndefined();
    });

    it('deletes an archived session whose clones were cleaned up', async () => {
      const session = await idleSession();
      await management.archive(session.id, {
        cleanup: [{ position: 0, action: 'discard' }],
      });
      const preview = await management.deletionPreview(session.id);
      expect(preview.directories).toEqual([]);
      await management.delete(session.id, { confirm: true });
      expect(harness.sessions.get(session.id)).toBeUndefined();
    });
  });

  describe('rename', () => {
    it('changes the title only', async () => {
      const session = await idleSession();
      const renamed = await harness.service.update(session.id, {
        title: '  Better name ',
      });
      expect(renamed).toMatchObject({
        title: 'Better name',
        slug: session.slug,
        cwd: session.cwd,
      });
      expect(renamed.directories[0].branch).toBe(`claude/${session.slug}`);
      await expect(
        harness.service.update(session.id, { title: '  ' }),
      ).rejects.toThrow('blank');
      await expect(
        harness.service.update(session.id, { title: 'x'.repeat(201) }),
      ).rejects.toThrow();
    });
  });
});
