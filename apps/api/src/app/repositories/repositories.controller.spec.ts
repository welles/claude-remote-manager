import { existsSync } from 'node:fs';
import { mkdir, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  RepositoryBranchesResponse,
  RepositoryDeletionPreview,
  RepositoryDto,
  RepositoryListResponse,
  SessionDto,
  UsageStatistics,
} from '@claude-remote-manager/shared-types';
import { GitService } from '../git/git.service';
import { createOrigin, git, gitSandbox } from '../git/testing/git-fixtures';
import { resultMessage, waitFor } from '../sessions/testing/fake-agent';
import {
  postJson,
  rawRequest,
  startTestApp,
  type TestApp,
} from '../testing/test-app';
import { WorkspaceEntries } from '../workspaces/workspace-entries';
import { RepositoriesService } from './repositories.service';

describe('repositories REST API', () => {
  let sandbox: ReturnType<typeof gitSandbox>;
  let testApp: TestApp;
  let origin: string;

  beforeEach(async () => {
    sandbox = gitSandbox('crm-repos-');
    origin = join(sandbox.dir, 'remotes', 'acme', 'tool.git');
    await createOrigin(origin);
    await git(origin, 'branch', 'release');
    testApp = await startTestApp();
  });

  afterEach(async () => {
    await testApp.close();
    sandbox.cleanup();
  });

  const get = async <T>(path: string) => {
    const response = await rawRequest(testApp.port, 'GET', path);
    return { status: response.status, body: response.json<T>() };
  };
  const patch = (path: string, body: unknown) =>
    rawRequest(
      testApp.port,
      'PATCH',
      path,
      { 'content-type': 'application/json' },
      JSON.stringify(body),
    );

  /** Registers the test repository and waits for the background clone. */
  const register = async (setupScript?: string): Promise<RepositoryDto> => {
    const response = await postJson(testApp.port, '/api/repositories', {
      cloneUrl: origin,
      ...(setupScript ? { setupScript } : {}),
    });
    expect(response.status).toBe(201);
    const created = response.json<RepositoryDto>();
    let current = created;
    for (let i = 0; i < 300 && !current.clonedAt; i++) {
      current = (await get<RepositoryDto>(`/api/repositories/${created.id}`))
        .body;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return current;
  };

  it('registers a repository by clone URL and clones it in the background', async () => {
    const response = await postJson(testApp.port, '/api/repositories', {
      cloneUrl: `${origin}/`,
      setupScript: 'npm ci\r\n',
    });
    expect(response.status).toBe(201);
    const created = response.json<RepositoryDto>();
    expect(created).toMatchObject({
      owner: 'acme',
      name: 'tool',
      fullName: 'acme/tool',
      cloneUrl: origin,
      localPath: join(testApp.config.reposDir, 'acme', 'tool'),
      setupScript: 'npm ci\n',
      local: false,
      clones: [],
    });

    let repository = created;
    for (let i = 0; i < 300 && !repository.clonedAt; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      repository = (await get<RepositoryDto>(`/api/repositories/${created.id}`))
        .body;
    }
    expect(repository).toMatchObject({
      defaultBranch: 'main',
      activity: null,
      lastError: null,
      fetchedAt: expect.any(String),
    });
    expect(
      (
        await get<RepositoryBranchesResponse>(
          `/api/repositories/${created.id}/branches`,
        )
      ).body,
    ).toEqual({ defaultBranch: 'main', branches: ['main', 'release'] });
    const list = await get<RepositoryListResponse>('/api/repositories');
    expect(list.body.repositories.map((r) => r.fullName)).toEqual([
      'acme/tool',
    ]);

    const fetch = await postJson(
      testApp.port,
      `/api/repositories/${created.id}/fetch`,
      {},
    );
    expect(fetch.status).toBe(202);
  });

  it('validates registrations and changes', async () => {
    const invalid: [unknown, number, string][] = [
      [{}, 400, 'cloneUrl must be a string'],
      [{ cloneUrl: 'http://example.com/a/b' }, 400, 'Unsupported protocol'],
      [{ cloneUrl: 'https://u:p@example.com/a/b' }, 400, 'credentials'],
      [{ cloneUrl: '--upload-pack=x' }, 400, 'start with "-"'],
      [
        { cloneUrl: origin, setupScript: 5 },
        400,
        'setupScript must be a string',
      ],
      [
        { cloneUrl: origin, setupScript: 'x'.repeat(20_001) },
        400,
        'longer than',
      ],
      [[], 400, 'body must be a JSON object'],
    ];
    for (const [body, status, message] of invalid) {
      const response = await postJson(testApp.port, '/api/repositories', body);
      expect(response.status).toBe(status);
      expect(response.json<{ message: string }>().message).toContain(message);
    }

    const repository = await register();
    const duplicate = await postJson(testApp.port, '/api/repositories', {
      cloneUrl: 'https://github.com/ACME/Tool.git',
    });
    expect(duplicate.status).toBe(409);

    const updated = await patch(`/api/repositories/${repository.id}`, {
      setupScript: 'npm ci',
    });
    expect(updated.status).toBe(200);
    expect(updated.json<RepositoryDto>().setupScript).toBe('npm ci');
    const cleared = await patch(`/api/repositories/${repository.id}`, {
      setupScript: '  ',
    });
    expect(cleared.json<RepositoryDto>().setupScript).toBeNull();
    expect((await patch(`/api/repositories/${repository.id}`, {})).status).toBe(
      400,
    );
    expect(
      (
        await patch('/api/repositories/0b8f6a3e-6f2d-4e1a-8b7c-5d4e3f2a1b0c', {
          setupScript: null,
        })
      ).status,
    ).toBe(404);
    expect((await get('/api/repositories/unknown')).status).toBe(404);
  });

  it('records clone errors', async () => {
    const response = await postJson(testApp.port, '/api/repositories', {
      cloneUrl: join(sandbox.dir, 'missing', 'repo'),
    });
    const id = response.json<RepositoryDto>().id;
    let repository = response.json<RepositoryDto>();
    for (let i = 0; i < 300 && !repository.lastError; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      repository = (await get<RepositoryDto>(`/api/repositories/${id}`)).body;
    }
    expect(repository).toMatchObject({
      clonedAt: null,
      lastError: expect.stringContaining('git fetch failed'),
    });
  });

  it('creates local projects', async () => {
    const response = await postJson(testApp.port, '/api/repositories', {
      projectName: 'new-app',
    });
    expect(response.status).toBe(201);
    const project = response.json<RepositoryDto>();
    expect(project).toMatchObject({
      owner: 'local',
      name: 'new-app',
      fullName: 'local/new-app',
      cloneUrl: null,
      local: true,
      localPath: join(testApp.config.reposDir, 'local', 'new-app'),
    });
    await waitFor(() => existsSync(join(project.localPath, 'HEAD')));
    expect(
      (
        await postJson(testApp.port, '/api/repositories', {
          projectName: 'new-app',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postJson(testApp.port, '/api/repositories', {
          projectName: '../x',
        })
      ).status,
    ).toBe(400);
  });

  describe('deleting', () => {
    const createProject = async (): Promise<RepositoryDto> => {
      const { id } = (
        await postJson(testApp.port, '/api/repositories', {
          projectName: 'new-app',
        })
      ).json<RepositoryDto>();
      for (let i = 0; i < 300; i++) {
        const { body } = await get<RepositoryDto>(`/api/repositories/${id}`);
        if (body.clonedAt && body.activity === null) {
          return body;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('The project was not created');
    };
    const remove = (id: string, body: unknown = { confirm: true }) =>
      postJson(testApp.port, `/api/repositories/${id}/delete`, body);

    it('deletes a local project and frees its name', async () => {
      const project = await createProject();
      expect(
        (
          await get<RepositoryDeletionPreview>(
            `/api/repositories/${project.id}/deletion`,
          )
        ).body,
      ).toEqual({
        repositoryId: project.id,
        blocked: null,
        sessions: [],
        branches: ['main'],
        bytes: expect.any(Number),
      });
      expect((await remove(project.id, {})).status).toBe(400);
      expect(existsSync(project.localPath)).toBe(true);

      expect((await remove(project.id)).status).toBe(204);
      expect(existsSync(project.localPath)).toBe(false);
      expect((await get(`/api/repositories/${project.id}`)).status).toBe(404);
      expect((await remove(project.id)).status).toBe(404);
      expect((await createProject()).id).not.toBe(project.id);
    });

    it('refuses while sessions use the project, archived ones included', async () => {
      const project = await createProject();
      const session = (
        await postJson(testApp.port, '/api/sessions', {
          prompt: 'Work',
          repositories: [{ repositoryId: project.id }],
        })
      ).json<SessionDto>();
      await waitFor(() => testApp.runner.runs.length === 1);
      testApp.runner.last.emit(resultMessage(10, 0.01));
      const waiting = async () =>
        (await get<SessionDto>(`/api/sessions/${session.id}`)).body.waitingFor;
      for (let i = 0; i < 300 && (await waiting()) !== 'message'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const archived = await postJson(
        testApp.port,
        `/api/sessions/${session.id}/archive`,
        { cleanup: [{ position: 0, action: 'discard' }] },
      );
      expect(archived.status).toBe(200);

      const { body } = await get<RepositoryDeletionPreview>(
        `/api/repositories/${project.id}/deletion`,
      );
      expect(body.sessions).toEqual([
        { id: session.id, title: 'Work', archived: true },
      ]);
      const refused = await remove(project.id);
      expect(refused.status).toBe(409);
      expect(refused.json<{ message: string }>().message).toContain(
        '1 session uses the project',
      );
      expect(existsSync(project.localPath)).toBe(true);

      const deleted = await postJson(
        testApp.port,
        `/api/sessions/${session.id}/delete`,
        { confirm: true, onlyArchived: true },
      );
      expect(deleted.status).toBe(204);
      expect((await remove(project.id)).status).toBe(204);
      // The usage stays under the deleted project's name.
      const usage = await get<UsageStatistics>(
        `/api/usage?groupBy=repository&granularity=day&tz=UTC`,
      );
      expect(usage.body.series.map((series) => series.label)).toEqual([
        'local/new-app',
      ]);
    });

    it('leaves the name free when removing the files fails, and removes them at the next start', async () => {
      const project = await createProject();
      const failing = jest
        .spyOn(WorkspaceEntries.prototype, 'remove')
        .mockRejectedValue(new Error('disk trouble'));
      expect((await remove(project.id)).status).toBe(204);
      const aside = join(
        testApp.config.reposDir,
        'local',
        `.deleted-${project.id}`,
      );
      expect(existsSync(join(aside, 'HEAD'))).toBe(true);
      expect(existsSync(project.localPath)).toBe(false);
      const again = await createProject();
      expect(again.localPath).toBe(project.localPath);
      failing.mockRestore();
      // Stopped before the record was removed: the mirror goes back.
      const kept = join(
        testApp.config.reposDir,
        'local',
        `.deleted-${again.id}`,
      );
      await rename(again.localPath, kept);

      await testApp.app.get(RepositoriesService).onModuleInit();
      await waitFor(() => !existsSync(aside));
      expect(existsSync(join(again.localPath, 'HEAD'))).toBe(true);
      expect(existsSync(kept)).toBe(false);
    });

    it('never deletes a repository with a remote', async () => {
      const repository = await register();
      const refused = await remove(repository.id);
      expect(refused.status).toBe(409);
      expect(refused.json<{ message: string }>().message).toContain(
        'Only local projects',
      );
      expect(existsSync(repository.localPath)).toBe(true);
    });

    it('leaves a project alone whose path points elsewhere, and keeps it listed', async () => {
      const project = await createProject();
      const elsewhere = `${project.localPath}-moved`;
      await rename(project.localPath, elsewhere);
      await symlink(elsewhere, project.localPath);
      const refused = await remove(project.id);
      expect(refused.status).toBe(409);
      expect(refused.json<{ message: string }>().message).toContain(
        'symbolic link',
      );
      expect(existsSync(join(elsewhere, 'HEAD'))).toBe(true);
      expect((await get(`/api/repositories/${project.id}`)).status).toBe(200);
    });
  });

  it('lists session clones per repository and marks orphaned and missing ones', async () => {
    const repository = await register();
    const created = await postJson(testApp.port, '/api/sessions', {
      prompt: 'Work',
      repositories: [{ repositoryId: repository.id }],
    });
    expect(created.status).toBe(201);
    const session = created.json<SessionDto>();
    await waitFor(() => testApp.runner.runs.length === 1);
    const sessionPath = join(
      testApp.config.sessionsDir,
      session.slug ?? '',
      'acme',
      'tool',
    );

    // A clone without session (e.g. left over from a deleted database), a
    // clone of an unregistered repository and an unused scratch directory.
    const orphan = join(testApp.config.sessionsDir, 'leftover', 'acme', 'tool');
    await new GitService().createSessionClone({
      mirrorPath: repository.localPath,
      path: orphan,
      remoteUrl: origin,
      branch: 'claude/leftover',
      baseCommit: await git(origin, 'rev-parse', 'main'),
    });
    const stray = join(testApp.config.sessionsDir, 'old', 'other', 'repo');
    await mkdir(stray, { recursive: true });
    const scratch = join(testApp.config.scratchDir, 'forgotten');
    await mkdir(scratch, { recursive: true });

    let list = (await get<RepositoryListResponse>('/api/repositories')).body;
    expect(list.strayDirectories).toEqual([scratch, stray].sort());
    expect(list.repositories[0].clones).toEqual(
      [
        {
          path: orphan,
          branch: 'claude/leftover',
          sessionId: null,
          sessionTitle: null,
          orphaned: true,
          missing: false,
        },
        {
          path: sessionPath,
          branch: `claude/${session.slug}`,
          sessionId: session.id,
          sessionTitle: 'Work',
          orphaned: false,
          missing: false,
        },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );

    await rename(sessionPath, `${sessionPath}-moved`);
    list = (await get<RepositoryListResponse>('/api/repositories')).body;
    expect(
      list.repositories[0].clones.find((clone) => clone.path === sessionPath),
    ).toMatchObject({ orphaned: false, missing: true });
  });
});
