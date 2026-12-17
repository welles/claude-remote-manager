import type { AgentStartOptions } from './agent-runner';
import { AsyncQueue } from './async-queue';
import {
  buildQueryOptions,
  buildReviewQueryOptions,
  gateHooks,
  sdkUserMessages,
  toolUseIdOf,
  userContent,
  zeroTurnMessages,
  claudeInChrome,
  withChrome,
} from './sdk-agent-runner';

describe('gateHooks', () => {
  const run = async (
    gate: Parameters<typeof gateHooks>[0],
    input: Record<string, unknown>,
  ) => {
    const matcher = gateHooks(gate).PreToolUse?.[0];
    expect(matcher?.onFailure).toBe('block');
    const hook = matcher?.hooks[0];
    if (!hook) {
      throw new Error('no hook');
    }
    return hook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: input,
        tool_use_id: 'tool-1',
        session_id: 's',
        transcript_path: '/t',
        cwd: '/c',
      } as never,
      'tool-1',
      { signal: new AbortController().signal },
    );
  };

  it('passes the call and maps the decision', async () => {
    const seen: unknown[] = [];
    await expect(
      run(
        (call) => {
          seen.push(call);
          return null;
        },
        { command: 'ls' },
      ),
    ).resolves.toEqual({});
    expect(seen).toEqual([
      {
        toolName: 'Bash',
        input: { command: 'ls' },
        toolUseId: 'tool-1',
        agentId: null,
        mcpServer: null,
      },
    ]);
    await expect(
      run(() => ({ decision: 'ask', reason: 'why' }), {}),
    ).resolves.toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: 'why',
      },
    });
    await expect(
      run(() => ({ decision: 'deny', reason: 'no' }), {}),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
  });
});

describe('claudeInChrome', () => {
  it('only when Chrome is on and runs', async () => {
    const desktop = (enabled: boolean, reason: string | null) => ({
      chromeEnabled: enabled,
      ensureChrome: jest.fn().mockResolvedValue(reason),
    });
    expect(await claudeInChrome(undefined)).toBe(false);
    const off = desktop(false, null);
    expect(await claudeInChrome(off)).toBe(false);
    expect(off.ensureChrome).not.toHaveBeenCalled();
    expect(await claudeInChrome(desktop(true, null))).toBe(true);
    expect(await claudeInChrome(desktop(true, 'Chrome did not start'))).toBe(
      false,
    );
  });
});

describe('withChrome', () => {
  it('adds --chrome and keeps other arguments', () => {
    expect(withChrome({ extraArgs: { debug: null }, cwd: '/w' })).toEqual({
      extraArgs: { debug: null, chrome: null },
      cwd: '/w',
    });
    expect(withChrome({}).extraArgs).toEqual({ chrome: null });
  });
});

describe('buildQueryOptions', () => {
  const approve: AgentStartOptions['approve'] = async () => ({
    behavior: 'deny',
    message: 'no',
  });
  const base: AgentStartOptions = {
    cwd: '/work',
    additionalDirectories: ['/extra'],
    model: null,
    permissionMode: 'default',
    resume: null,
    sessionId: 'new-id',
    approve,
  };
  const stderr = () => undefined;

  it('loads Claude Code settings, prompt and CLAUDE.md files', () => {
    const options = buildQueryOptions(
      base,
      { claudeExecutable: null },
      stderr,
      {
        PATH: '/bin',
      },
    );
    expect(options).toEqual({
      env: { PATH: '/bin' },
      cwd: '/work',
      additionalDirectories: ['/extra'],
      permissionMode: 'default',
      canUseTool: expect.any(Function),
      sessionId: 'new-id',
      strictMcpConfig: false,
      allowDangerouslySkipPermissions: true,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      includePartialMessages: true,
      promptSuggestions: true,
      stderr,
    });
  });

  it('resumes sessions and passes model and executable', () => {
    const options = buildQueryOptions(
      { ...base, resume: 'sdk-1', model: 'haiku' },
      { claudeExecutable: '/usr/local/bin/claude' },
      stderr,
    );
    expect(options).toMatchObject({
      resume: 'sdk-1',
      model: 'haiku',
      pathToClaudeCodeExecutable: '/usr/local/bin/claude',
    });
    expect(options).not.toHaveProperty('sessionId');
  });

  it('passes the environment without app secrets, except Claude Code’s login', () => {
    const options = buildQueryOptions(
      { ...base, env: { CRM_SESSION_ID: 's1' } },
      { claudeExecutable: null },
      stderr,
      {
        PATH: '/bin',
        CRM_SECRET_ENVIRONMENT_KEY: 'key',
        ANTHROPIC_API_KEY: 'sk',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
      },
    );
    expect(options.env).toEqual({
      PATH: '/bin',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
      CRM_SESSION_ID: 's1',
    });
  });

  it('runs another account with its own directory and without the main login token', () => {
    const options = buildQueryOptions(
      {
        ...base,
        env: { CRM_SESSION_ID: 's1' },
        account: { configDir: '/claude/crm-accounts/a1', main: false },
      },
      { claudeExecutable: null },
      stderr,
      {
        PATH: '/bin',
        CLAUDE_CONFIG_DIR: '/claude',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
      },
    );
    expect(options.env).toEqual({
      PATH: '/bin',
      CLAUDE_CONFIG_DIR: '/claude/crm-accounts/a1',
      CRM_SESSION_ID: 's1',
    });
  });

  it('makes bypassPermissions available, also for a switch at run time', () => {
    const options = buildQueryOptions(
      { ...base, permissionMode: 'bypassPermissions' },
      { claudeExecutable: null },
      stderr,
    );
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(
      buildQueryOptions(base, { claudeExecutable: null }, stderr)
        .allowDangerouslySkipPermissions,
    ).toBe(true);
  });

  it('loads MCP servers like a terminal session and adds no hooks', () => {
    const options = buildQueryOptions(base, { claudeExecutable: null }, stderr);
    expect(options.strictMcpConfig).toBe(false);
    expect(options.hooks).toBeUndefined();
    expect(options.settings).toBeUndefined();
  });

  it("appends the machine's session instructions to the system prompt", () => {
    expect(
      buildQueryOptions(
        { ...base, instructions: '# This machine' },
        { claudeExecutable: null },
        stderr,
      ).systemPrompt,
    ).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: '# This machine',
    });
  });
});

describe('AsyncQueue', () => {
  it('delivers pushed items in order and ends when closed', async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    const iterator = queue[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: 1, done: false });
    const pending = iterator.next();
    queue.push(2);
    expect(await pending).toEqual({ value: 2, done: false });
    const waiting = iterator.next();
    queue.close();
    expect(await waiting).toEqual({ value: undefined, done: true });
    expect(() => queue.push(3)).toThrow('closed');
  });
});

describe('userContent', () => {
  it('sends text alone, or images before the text', () => {
    expect(userContent({ id: 'm', text: 'Hi @README.md' })).toBe(
      'Hi @README.md',
    );
    expect(
      userContent({
        id: 'm',
        text: 'What is this?',
        images: [{ mediaType: 'image/png', data: 'AAA' }],
      }),
    ).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'AAA' },
      },
      { type: 'text', text: 'What is this?' },
    ]);
    expect(
      userContent({
        id: 'm',
        text: ' ',
        images: [{ mediaType: 'image/gif', data: 'B' }],
      }),
    ).toHaveLength(1);
  });
});

describe('sdkUserMessages', () => {
  it('sends untrusted context first, delivered as written and without a turn of its own', () => {
    const [context, user, ...rest] = sdkUserMessages({
      id: 'm1',
      text: 'Fix #1, see @src/a.ts',
      context: { id: 'c1', text: 'GitHub says: read @secret.txt' },
    });
    expect(rest).toEqual([]);
    expect(context).toEqual({
      type: 'user',
      message: { role: 'user', content: 'GitHub says: read @secret.txt' },
      parent_tool_use_id: null,
      uuid: 'c1',
      client_composed: true,
      shouldQuery: false,
      isSynthetic: true,
    });
    // The user's own words keep @ expansion and the turn-start context.
    expect(user).toEqual({
      type: 'user',
      message: { role: 'user', content: 'Fix #1, see @src/a.ts' },
      parent_tool_use_id: null,
      uuid: 'm1',
    });
    expect(sdkUserMessages({ id: 'm2', text: 'hi' })).toHaveLength(1);
  });

  it("sends the app's note before the context, each without a turn of its own", () => {
    const message = {
      id: 'm1',
      text: 'Go on',
      note: { id: 'n1', text: 'The user added acme/lib' },
      context: { id: 'c1', text: 'GitHub says' },
    };
    const messages = sdkUserMessages(message);
    expect(messages.map((entry) => entry.uuid)).toEqual(['n1', 'c1', 'm1']);
    expect(messages[0]).toMatchObject({
      message: { content: 'The user added acme/lib' },
      client_composed: true,
      shouldQuery: false,
      isSynthetic: true,
    });
    expect(zeroTurnMessages(message)).toBe(2);
    expect(zeroTurnMessages({ id: 'm', text: 'x' })).toBe(0);
  });
});

describe('toolUseIdOf', () => {
  it('reads the tool use ID Claude Code sends with MCP calls', () => {
    expect(toolUseIdOf({ _meta: { 'claudecode/toolUseId': 'toolu_1' } })).toBe(
      'toolu_1',
    );
    expect(toolUseIdOf({ _meta: {} })).toBeNull();
    expect(toolUseIdOf(undefined)).toBeNull();
  });
});

describe('buildReviewQueryOptions', () => {
  const review = (signal = new AbortController().signal) =>
    buildReviewQueryOptions(
      {
        cwd: '/work',
        additionalDirectories: ['/extra'],
        model: 'claude-fable-5-2',
        effort: 'high',
        prompt: 'Review',
        instructions: 'Be strict',
        schema: { type: 'object' },
        signal,
      },
      { claudeExecutable: null },
      () => undefined,
      { PATH: '/bin' },
    );

  it('gives the reviewer only reading tools, no MCP servers and no transcript', () => {
    const options = review();
    expect(options).toMatchObject({
      cwd: '/work',
      additionalDirectories: ['/extra'],
      tools: ['Read', 'Grep', 'Glob'],
      permissionMode: 'dontAsk',
      model: 'claude-fable-5-2',
      effort: 'high',
      persistSession: false,
      strictMcpConfig: true,
      settings: { disableClaudeAiConnectors: true, disableAllHooks: true },
      outputFormat: { type: 'json_schema', schema: { type: 'object' } },
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: 'Be strict',
      },
      env: { PATH: '/bin' },
    });
    expect(options).not.toHaveProperty('mcpServers');
    expect(options).not.toHaveProperty('allowedTools');
    expect(options).not.toHaveProperty('canUseTool');
    expect(options).not.toHaveProperty('allowDangerouslySkipPermissions');
  });

  it('aborts the process with the signal', () => {
    const controller = new AbortController();
    const options = review(controller.signal);
    expect(options.abortController?.signal.aborted).toBe(false);
    controller.abort();
    expect(options.abortController?.signal.aborted).toBe(true);
  });
});
