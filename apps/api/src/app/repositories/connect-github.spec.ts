import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { commitFile, git } from '../git/testing/git-fixtures';
import { WorkspaceHarness } from '../workspaces/testing/workspace-harness';

describe('projects on GitHub', () => {
  let harness: WorkspaceHarness;

  beforeEach(async () => {
    harness = new WorkspaceHarness();
    await harness.start();
  });
  afterEach(() => harness.close());

  /**
   * A bare repository standing in for github.com/<owner>/<name>: git
   * rewrites the GitHub URL to it, so pushes and fetches are real.
   */
  const fakeRemote = async (owner: string, name: string) => {
    const bare = join(harness.dir, 'github', owner, `${name}.git`);
    await mkdir(bare, { recursive: true });
    await git(bare, 'init', '--quiet', '--bare');
    await git(
      harness.dir,
      'config',
      '--global',
      `url.${bare}.insteadOf`,
      `https://github.com/${owner}/${name}.git`,
    );
    return bare;
  };

  /** A local project with one session that committed something. */
  const project = async () => {
    const session = await harness.service.create({
      prompt: 'Start',
      newProject: { name: 'tool' },
    });
    await harness.prepared(session.id);
    const dto = harness.service.get(session.id);
    await commitFile(dto.cwd, 'tool.txt', 'v1');
    return { session: dto, id: dto.directories[0].repository?.id as string };
  };

  it('creates the repository in an organization, pushes the project and keeps its clones', async () => {
    harness.github.addOrganization('acme');
    const bare = await fakeRemote('acme', 'tool');
    const { session, id } = await project();
    const mirror = harness.repositoryRecords.require(id).localPath;

    const connected = await harness.repositories.connectGitHub(id, {
      mode: 'create',
      owner: 'acme',
      description: 'A tool',
    });

    const created = harness.github.repositories.find(
      (entry) => entry.owner === 'acme' && entry.name === 'tool',
    );
    expect(created).toMatchObject({ private: true, description: 'A tool' });
    expect(connected).toMatchObject({
      fullName: 'acme/tool',
      local: false,
      cloneUrl: 'https://github.com/acme/tool.git',
      localPath: mirror,
      defaultBranch: 'main',
      github: {
        repositoryId: created?.id,
        htmlUrl: 'https://github.com/acme/tool',
      },
      lastError: null,
    });
    // The project's main (with the initial commit) is on "GitHub" now.
    expect(await git(bare, 'rev-parse', 'main')).toBe(
      await git(mirror, 'rev-parse', 'main'),
    );
    // The existing session clone points to GitHub and stays listed.
    expect(await git(session.cwd, 'config', 'remote.origin.url')).toBe(
      'https://github.com/acme/tool.git',
    );
    // Pushing from it uses the user's own credentials, no helper of the app.
    await expect(
      git(session.cwd, 'config', '--local', '--get-all', 'credential.helper'),
    ).rejects.toThrow();
    const listed = await harness.repositories.list();
    expect(listed.repositories[0].clones).toEqual([
      expect.objectContaining({
        path: session.cwd,
        missing: false,
        orphaned: false,
      }),
    ]);
    expect(listed.strayDirectories).toEqual([]);
    // A new session of it is an ordinary GitHub clone.
    const next = await harness.service.create({
      prompt: 'Next',
      repositories: [{ repositoryId: id }],
    });
    await harness.prepared(next.id);
    expect(harness.service.get(next.id).cwd).toContain('/acme/tool');
  });

  it('attaches an existing empty repository', async () => {
    const existing = harness.github.addRepository('alice', 'tool-home');
    const bare = await fakeRemote('alice', 'tool-home');
    const { id } = await project();
    const connected = await harness.repositories.connectGitHub(id, {
      mode: 'attach',
      githubRepositoryId: existing.id,
    });
    expect(connected.fullName).toBe('alice/tool-home');
    expect(await git(bare, 'branch', '--list')).toContain('main');
  });

  it("creates the repository in the owner's own account", async () => {
    const bare = await fakeRemote('alice', 'tool-public');
    const { id } = await project();
    const connected = await harness.repositories.connectGitHub(id, {
      mode: 'create',
      owner: 'alice',
      name: 'tool-public',
      private: false,
    });
    expect(connected.fullName).toBe('alice/tool-public');
    expect(harness.github.requestsTo('POST', /^\/user\/repos$/)).toHaveLength(
      1,
    );
    expect(harness.github.repositories).toEqual([
      expect.objectContaining({
        owner: 'alice',
        name: 'tool-public',
        private: false,
      }),
    ]);
    expect(await git(bare, 'branch', '--list')).toContain('main');
  });

  it('refuses foreign accounts and repositories with remote', async () => {
    const { id } = await project();
    await expect(
      harness.repositories.connectGitHub(id, { mode: 'create', owner: 'bob' }),
    ).rejects.toThrow(
      'bob is neither your GitHub account nor one of your organizations',
    );
    expect(harness.github.requestsTo('POST', /repos$/)).toHaveLength(0);
    expect(harness.repositoryRecords.require(id).cloneUrl).toBeNull();
    const plain = await harness.addRepository('acme', 'plain');
    await expect(
      harness.repositories.connectGitHub(plain.id, {
        mode: 'create',
        owner: 'alice',
      }),
    ).rejects.toThrow(ConflictException);
    await expect(
      harness.repositories.connectGitHub(id, { mode: 'other' } as never),
    ).rejects.toThrow('mode must be');
  });

  describe('new project on GitHub', () => {
    /** The remote with the first commit GitHub makes (`auto_init`). */
    const initializedRemote = async (owner: string, name: string) => {
      const bare = await fakeRemote(owner, name);
      const work = join(harness.dir, 'work', owner, name);
      await mkdir(work, { recursive: true });
      await git(work, 'init', '--quiet', '-b', 'main');
      await commitFile(work, 'README.md', `# ${name}`);
      await git(work, 'push', '--quiet', bare, 'main');
      await git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      return bare;
    };

    it('starts a session in a new repository of an organization', async () => {
      harness.github.addOrganization('acme');
      await initializedRemote('acme', 'tool');
      const session = await harness.service.create({
        prompt: 'Start',
        newProject: { name: 'tool', github: { owner: 'acme' } },
      });
      await harness.prepared(session.id);

      const [request] = harness.github.requestsTo(
        'POST',
        /^\/orgs\/acme\/repos$/,
      );
      expect(request.body).toEqual({
        name: 'tool',
        private: true,
        auto_init: true,
      });
      const dto = harness.service.get(session.id);
      expect(dto.cwd).toContain('/acme/tool');
      expect(await git(dto.cwd, 'config', 'remote.origin.url')).toBe(
        'https://github.com/acme/tool.git',
      );
      expect(await git(dto.cwd, 'ls-files')).toBe('README.md');
      const { repositories } = await harness.repositories.list();
      expect(repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme/tool',
          local: false,
          defaultBranch: 'main',
          lastError: null,
        }),
      ]);
    });

    it("registers a public one in the owner's account", async () => {
      await initializedRemote('alice', 'site');
      const created = await harness.repositories.register({
        projectName: ' site ',
        github: { owner: 'alice', private: false },
        setupScript: 'npm ci',
      });
      expect(created).toMatchObject({
        fullName: 'alice/site',
        setupScript: 'npm ci',
        defaultBranch: 'main',
        lastError: null,
      });
      expect(created.clonedAt).not.toBeNull();
      expect(harness.github.repositories).toEqual([
        expect.objectContaining({ name: 'site', private: false }),
      ]);
    });

    it('registers nothing when the repository cannot be created', async () => {
      harness.github.addRepository('alice', 'taken');
      const create = (name: string, github: unknown) =>
        harness.service.create({
          prompt: 'Start',
          newProject: { name, github } as never,
        });
      await expect(create('taken', { owner: 'alice' })).rejects.toThrow(
        'name already exists on this account',
      );
      await expect(create('tool', { owner: 'bob' })).rejects.toThrow(
        'bob is neither your GitHub account nor one of your organizations',
      );
      await expect(create('../x', { owner: 'alice' })).rejects.toThrow(
        'project name',
      );
      await expect(create('tool', 'alice')).rejects.toThrow(
        'github must be a JSON object',
      );
      await expect(create('tool', {})).rejects.toThrow('owner');
      expect(harness.repositoryRecords.list()).toEqual([]);
      expect(harness.github.requestsTo('POST', /repos$/)).toHaveLength(1);
    });

    it('waits for the first commit, and keeps the repository when the clone fails', async () => {
      harness.repositories.newRepositoryRetryMs = 1;
      const update = jest
        .spyOn(harness.git, 'updateMirror')
        .mockResolvedValueOnce({ defaultBranch: null, created: true })
        .mockResolvedValueOnce({ defaultBranch: 'main', created: false });
      const late = await harness.repositories.register({
        projectName: 'late',
        github: { owner: 'alice' },
      });
      expect(late.defaultBranch).toBe('main');
      expect(update).toHaveBeenCalledTimes(2);

      update.mockRejectedValue(new Error('offline'));
      const failed = await harness.repositories.register({
        projectName: 'failed',
        github: { owner: 'alice' },
      });
      expect(failed).toMatchObject({
        fullName: 'alice/failed',
        lastError: 'offline',
      });
    });

    it('does not hold the request while the clone hangs', async () => {
      harness.repositories.newRepositoryWaitMs = 10;
      let finish = (): void => undefined;
      jest.spyOn(harness.git, 'updateMirror').mockReturnValue(
        new Promise((resolve) => {
          finish = () => resolve({ defaultBranch: 'main', created: true });
        }),
      );
      const created = await harness.repositories.register({
        projectName: 'slow',
        github: { owner: 'alice' },
      });
      expect(created).toMatchObject({
        fullName: 'alice/slow',
        clonedAt: null,
      });
      finish();
    });

    /** Registers `cloneUrl` while GitHub creates the repository. */
    const registerMeanwhile = (cloneUrl: string) => {
      const create = harness.github.service.createRepository.bind(
        harness.github.service,
      );
      jest
        .spyOn(harness.git, 'updateMirror')
        .mockResolvedValue({ defaultBranch: 'main', created: true });
      jest
        .spyOn(harness.github.service, 'createRepository')
        .mockImplementation(async (input) => {
          const created = await create(input);
          await harness.repositories.register({ cloneUrl });
          return created;
        });
    };

    it('uses the registration made while GitHub created the repository', async () => {
      registerMeanwhile('https://github.com/alice/both.git');
      const created = await harness.repositories.register({
        projectName: 'both',
        github: { owner: 'alice' },
        setupScript: 'npm ci',
      });
      expect(created.setupScript).toBe('npm ci');
      expect(created.github?.repositoryId).toBe(
        harness.github.repositories[0].id,
      );
      expect(harness.repositoryRecords.list()).toHaveLength(1);
    });

    it('refuses a registration with another remote made meanwhile', async () => {
      registerMeanwhile('https://gitlab.example/alice/both.git');
      await expect(
        harness.repositories.register({
          projectName: 'both',
          github: { owner: 'alice' },
        }),
      ).rejects.toThrow(
        'alice/both was created on GitHub, but the name was registered meanwhile with https://gitlab.example/alice/both.git',
      );
      expect(harness.repositoryRecords.list()).toEqual([
        expect.objectContaining({ githubRepositoryId: null }),
      ]);
    });

    it('names the created repository when the session fails after it', async () => {
      await initializedRemote('alice', 'tool');
      jest.spyOn(harness.sessions, 'create').mockImplementation(() => {
        throw Object.assign(new Error('taken'), { code: 'SQLITE_CONSTRAINT' });
      });
      await expect(
        harness.service.create({
          prompt: 'Start',
          newProject: { name: 'tool', github: { owner: 'alice' } },
        }),
      ).rejects.toThrow(
        'alice/tool was created on GitHub and is registered; choose it as the repository',
      );
    });
  });
});
