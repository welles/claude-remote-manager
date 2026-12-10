import type { AgentTool } from '../agent/agent-runner';
import type { GitHubSecrets } from '../github/github-secrets';
import {
  githubSecretCall,
  githubSecretCallAlwaysAsks,
  githubSecretTools,
  type GitHubSecretToolDeps,
} from './github-secret-tools';

describe('GitHub secret tools', () => {
  let calls: unknown[][];
  let dialogValues: Map<string, string>;
  let tools: AgentTool[];

  const fakeSecrets = {
    setSecret: async (...args: unknown[]) => {
      calls.push(['setSecret', ...args]);
      return 'created';
    },
    deleteSecret: async (...args: unknown[]) => {
      calls.push(['deleteSecret', ...args]);
    },
    setVariable: async (...args: unknown[]) => {
      calls.push(['setVariable', ...args]);
      return 'updated';
    },
    deleteVariable: async (...args: unknown[]) => {
      calls.push(['deleteVariable', ...args]);
    },
    list: async () => ({
      target: { store: 'actions', environment: null },
      secrets: { ok: true, items: [{ name: 'A', updatedAt: null }] },
      variables: { ok: false, error: 'no permission' },
      environments: { ok: true, items: [] },
    }),
  } as unknown as GitHubSecrets;

  const repository = {
    installationId: 1,
    repositoryId: 2,
    fullName: 'alice/app',
  };

  beforeEach(() => {
    calls = [];
    dialogValues = new Map([['tool-1', 'pa55word']]);
    const deps: GitHubSecretToolDeps = {
      secrets: fakeSecrets,
      repositoryOf: (_session, name) => {
        if (name && name !== 'alice/app') {
          throw new Error(`${name} is not a GitHub repository of this session`);
        }
        return 'repo-id';
      },
      githubRepository: () => repository,
      environmentVariable: (_session, name) =>
        name === 'DEPLOY_KEY' ? 'from-env' : undefined,
      takeDialogValue: (_session, toolUseId) => {
        const value = toolUseId ? dialogValues.get(toolUseId) : undefined;
        if (toolUseId) {
          dialogValues.delete(toolUseId);
        }
        return value;
      },
    };
    tools = githubSecretTools('session-1', deps);
  });

  const run = (
    name: string,
    input: Record<string, unknown>,
    toolUseId = 'tool-1',
  ) => {
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) {
      throw new Error(`no tool ${name}`);
    }
    return tool.handler(input, { toolUseId });
  };

  it('takes the value from the call, the environment or the dialog', async () => {
    expect(
      await run('set_github_secret', { name: 'A', value: 'by-claude' }),
    ).toEqual({
      text: 'Created the secret A in Actions of alice/app, with the value from your call.',
    });
    const env = await run('set_github_secret', {
      name: 'B',
      store: 'environment',
      environment: 'production',
      from_env: 'DEPLOY_KEY',
    });
    expect(env.text).toContain('environment "production"');
    const dialog = await run('set_github_secret', {
      name: 'C',
      ask_user: true,
    });
    expect(dialog.text).toContain('as the user typed it');
    expect(calls.map((call) => call[4])).toEqual([
      'by-claude',
      'from-env',
      'pa55word',
    ]);
    // No result ever repeats a value.
    for (const text of [env.text, dialog.text]) {
      expect(text).not.toMatch(/from-env|pa55word/);
    }
    // A typed value is used once.
    expect(
      await run('set_github_secret', { name: 'C', ask_user: true }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining('no value was entered'),
    });
  });

  it('refuses unclear or impossible calls', async () => {
    expect(
      await run('set_github_secret', { name: 'A', value: 'v', ask_user: true }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining('exactly one'),
    });
    expect(
      await run('set_github_secret', { name: 'A', from_env: 'MISSING' }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining('has no variable MISSING'),
    });
    expect(
      await run('delete_github_secret', { name: 'A', repository: 'other/x' }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining('other/x'),
    });
    expect(
      await run('set_github_variable', {
        name: 'A',
        value: 'v',
        store: 'environment',
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining('Name the environment'),
    });
    expect(calls).toEqual([]);
  });

  it('sets and deletes variables and deletes secrets', async () => {
    expect(
      (await run('set_github_variable', { name: 'MODE', value: 'x' })).text,
    ).toBe('Updated the variable MODE in Actions of alice/app.');
    expect(
      (
        await run('delete_github_secret', {
          name: 'NPM',
          store: 'dependabot',
        })
      ).text,
    ).toBe('Deleted the secret NPM from Dependabot of alice/app.');
    expect((await run('delete_github_variable', { name: 'MODE' })).text).toBe(
      'Deleted the variable MODE from Actions of alice/app.',
    );
  });

  it('lists names and says what could not be read', async () => {
    const result = await run('list_github_secrets', {});
    expect(result.text).toContain('Secrets:\n- A');
    expect(result.text).toContain(
      'Variables: could not be read (no permission)',
    );
    expect(result.text).toContain('Environments: none');
  });

  it('describes calls for the approval without secret values', () => {
    const call = githubSecretCall(
      'mcp__crm__set_github_secret',
      { name: 'A', value: 'hidden', environment: 'prod' },
      'alice/app',
    );
    expect(call).toEqual({
      action: 'set_secret',
      repository: 'alice/app',
      store: 'environment',
      environment: 'prod',
      name: 'A',
      valueSource: 'claude',
      environmentVariable: null,
      value: null,
    });
    expect(JSON.stringify(call)).not.toContain('hidden');
    expect(
      githubSecretCall(
        'mcp__crm__set_github_variable',
        { name: 'V', value: 'shown' },
        null,
      ),
    ).toMatchObject({ action: 'set_variable', value: 'shown' });
    expect(
      githubSecretCall('mcp__crm__list_github_secrets', {}, null),
    ).toBeNull();
    expect(githubSecretCall('Bash', {}, null)).toBeNull();
    const ask = (tool: string, input: Record<string, unknown>) => {
      const described = githubSecretCall(`mcp__crm__${tool}`, input, null);
      return described ? githubSecretCallAlwaysAsks(described) : null;
    };
    expect(ask('delete_github_secret', { name: 'A' })).toBe(true);
    expect(ask('delete_github_variable', { name: 'A' })).toBe(true);
    expect(ask('set_github_secret', { name: 'A', ask_user: true })).toBe(true);
    expect(ask('set_github_secret', { name: 'A', from_env: 'X' })).toBe(false);
    expect(ask('set_github_variable', { name: 'A', value: 'v' })).toBe(false);
  });
});
