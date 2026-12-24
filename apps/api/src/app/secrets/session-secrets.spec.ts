import { existsSync, readFileSync } from 'node:fs';
import type { AgentTool } from '../agent/agent-runner';
import {
  LIST_SECRETS_TOOL_NAME,
  READ_SECRET_TOOL_NAME,
} from '../sessions/app-tools';
import { flush, waitFor } from '../sessions/testing/fake-agent';
import { SessionEventRepository } from '../sessions/session-event.repository';
import { sessionAllows } from '../sessions/permission-requests';
import { WorkspaceHarness } from '../workspaces/testing/workspace-harness';

describe('secrets in sessions', () => {
  let harness: WorkspaceHarness;

  beforeEach(async () => {
    harness = new WorkspaceHarness();
    await harness.start();
  });
  afterEach(() => harness.close());

  const SECRET = 'sk_live_abcdef123';

  const started = async () => {
    const session = await harness.service.create({
      prompt: 'Work',
      scratch: true,
    });
    await harness.prepared(session.id);
    const options = harness.runner.last.options;
    const tool = (name: string) =>
      options.tools?.find((entry) => entry.name === name) as AgentTool;
    return {
      session,
      options,
      list: tool('list_secrets'),
      read: tool('read_secret'),
    };
  };

  it('lists names and descriptions, never values', async () => {
    harness.secrets.create({
      name: 'API_TOKEN',
      description: 'Payments sandbox',
      value: SECRET,
    });
    harness.secrets.create({ name: 'OTHER', value: 'value-2' });
    const { list, options } = await started();
    expect(options.allowedTools).toEqual(
      expect.arrayContaining([LIST_SECRETS_TOOL_NAME, READ_SECRET_TOOL_NAME]),
    );
    const result = await list.handler({}, { toolUseId: 't0' });
    expect(result.text).toBe('- API_TOKEN: Payments sandbox\n- OTHER');
    expect(result.text).not.toContain(SECRET);
  });

  it('asks every time when allowed once, gives a file and masks the value', async () => {
    harness.secrets.create({
      name: 'API_TOKEN',
      description: 'Payments sandbox',
      value: SECRET,
    });
    const { session, read } = await started();
    harness.approver.autoAnswer = { decision: 'allow', scope: 'once' };

    const result = await read.handler(
      { name: 'API_TOKEN', reason: 'Call the API' },
      { toolUseId: 't1' },
    );
    expect(result.isError).toBeUndefined();
    expect(result.text).not.toContain(SECRET);
    const path = /in the file (\S+)/.exec(result.text)?.[1] as string;
    expect(readFileSync(path, 'utf8')).toBe(SECRET);
    expect(path.startsWith(harness.config.secretFilesDir)).toBe(true);

    const request = harness.approver.requests[0];
    expect(request).toMatchObject({
      sessionId: session.id,
      toolName: READ_SECRET_TOOL_NAME,
      toolUseId: 't1',
      secretRead: {
        name: 'API_TOKEN',
        description: 'Payments sandbox',
        reason: 'Call the API',
      },
    });
    const [event] = harness.eventsOfType(session.id, 'permission.request');
    expect(event.secretRead?.name).toBe('API_TOKEN');
    expect(event.sessionAllow?.rules).toEqual([
      `${READ_SECRET_TOOL_NAME}(API_TOKEN)`,
    ]);

    // Asked again: allowed once only.
    await read.handler(
      { name: 'API_TOKEN', reason: 'Again' },
      { toolUseId: 't2' },
    );
    expect(harness.approver.requests).toHaveLength(2);

    // From now on the value is masked in what Claude prints.
    harness.runner.last.emit({
      type: 'assistant',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'text', text: `The token is ${SECRET}.` }],
      },
      parent_tool_use_id: null,
    } as never);
    await flush();
    const texts = JSON.stringify(harness.eventsOf(session.id));
    expect(texts).toContain('The token is ***.');
    expect(texts).not.toContain(SECRET);

    // The file goes with the process.
    await harness.service.end(session.id);
    await waitFor(() => !existsSync(path));
  });

  it('gives a secret allowed for the session unasked, also to a later process', async () => {
    harness.secrets.create({ name: 'API_TOKEN', value: SECRET });
    const { session, read } = await started();
    harness.approver.autoAnswer = { decision: 'allow', scope: 'session' };
    const first = await read.handler(
      { name: 'API_TOKEN', reason: 'Deploy' },
      { toolUseId: 't1' },
    );
    expect(first.text).toContain('allowed it for the rest of the session');
    harness.approver.autoAnswer = null;
    const second = await read.handler(
      { name: 'API_TOKEN', reason: 'Deploy again' },
      { toolUseId: 't2' },
    );
    expect(second.isError).toBeUndefined();
    expect(harness.approver.requests).toHaveLength(1);
    expect(
      harness.secrets.allowedForSession(
        session.id,
        harness.secrets.byName('API_TOKEN')?.id as string,
      ),
    ).toBe(true);
  });

  it('gives nothing when denied or unknown', async () => {
    harness.secrets.create({ name: 'API_TOKEN', value: SECRET });
    const { read } = await started();
    harness.approver.autoAnswer = {
      decision: 'deny',
      message: 'Not this one',
    };
    const denied = await read.handler(
      { name: 'API_TOKEN', reason: 'x' },
      { toolUseId: 't1' },
    );
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('Not this one');
    expect(existsSync(harness.config.secretFilesDir)).toBe(false);

    const unknown = await read.handler(
      { name: 'NOPE', reason: 'x' },
      { toolUseId: 't2' },
    );
    expect(unknown.isError).toBe(true);
    expect(harness.approver.requests).toHaveLength(1);
  });

  it('gives nothing when the secret was renamed while the user decided', async () => {
    const created = harness.secrets.create({
      name: 'API_TOKEN',
      value: SECRET,
    });
    const { session, read } = await started();
    const pending = read.handler(
      { name: 'API_TOKEN', reason: 'x' },
      { toolUseId: 't1' },
    );
    await flush();
    harness.secrets.update(created.id, { name: 'OLD_TOKEN' });
    harness.secrets.create({ name: 'API_TOKEN', value: 'another-value' });
    const [request] = harness.eventsOfType(session.id, 'permission.request');
    harness.approver.respond(session.id, request.requestId, {
      decision: 'allow',
    });
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('renamed to OLD_TOKEN');
    expect(existsSync(harness.config.secretFilesDir)).toBe(false);
  });

  it('withdraws the request when the engine abandons the call', async () => {
    harness.secrets.create({ name: 'API_TOKEN', value: SECRET });
    const { session, read } = await started();
    const abort = new AbortController();
    const pending = read.handler(
      { name: 'API_TOKEN', reason: 'x' },
      { toolUseId: 't1', signal: abort.signal },
    );
    await flush();
    expect(harness.approver.hasPending(session.id)).toBe(true);
    abort.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(harness.approver.hasPending(session.id)).toBe(false);
    expect(
      harness.eventsOfType(session.id, 'permission.resolved'),
    ).toHaveLength(1);
  });

  it('keeps a secret a session received until it is archived or deleted', async () => {
    const secret = harness.secrets.create({ name: 'API_TOKEN', value: SECRET });
    const { session, read } = await started();
    harness.approver.autoAnswer = { decision: 'allow', scope: 'once' };
    await read.handler({ name: 'API_TOKEN', reason: 'x' }, { toolUseId: 't1' });

    expect(harness.secrets.get(secret.id).sessions).toEqual([
      { id: session.id, title: 'Work', archived: false },
    ]);
    const plan = { id: secret.id, updatedAt: 0, sessionIds: [session.id] };
    expect(() => harness.secrets.remove(plan)).toThrow(/Work/);
    await harness.service.end(session.id);
    harness.sessions.delete(session.id);
    harness.service.forget(session.id);
    harness.secrets.remove(harness.secrets.planRemoval(secret.id));
    expect(harness.secrets.list()).toEqual([]);
  });

  /** A started session that received API_TOKEN (allowed once). */
  const granted = async () => {
    harness.secrets.create({ name: 'API_TOKEN', value: SECRET });
    const started_ = await started();
    harness.approver.autoAnswer = { decision: 'allow', scope: 'once' };
    await started_.read.handler(
      { name: 'API_TOKEN', reason: 'x' },
      { toolUseId: 'grant' },
    );
    harness.approver.autoAnswer = null;
    return started_;
  };

  it('masks a received secret split across streamed pieces', async () => {
    const { session } = await granted();
    const base = { parent_tool_use_id: null, uuid: 'u', session_id: 's' };
    const delta = (text: string) => ({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      },
      ...base,
    });
    harness.runner.last.emit(
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm2' } },
        ...base,
      } as never,
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
        ...base,
      } as never,
      delta('Key: sk_live_') as never,
      delta('abcdef123 done, more words follow') as never,
    );
    await flush();
    const streamed = harness
      .eventsOfType(session.id, 'assistant.delta')
      .map((event) => event.text)
      .join('');
    expect(streamed).toContain('Key: ***');
    expect(streamed).not.toContain('sk_live_');
  });

  it('masks a received secret cut by the truncation of a tool result', async () => {
    const { session } = await granted();
    const output = `${'x'.repeat(7995)}${SECRET} and more`;
    harness.runner.last.emit(
      {
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'bash-1',
              name: 'Bash',
              input: { command: 'cat' },
            },
          ],
        },
        parent_tool_use_id: null,
      } as never,
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'bash-1', content: output },
          ],
        },
        parent_tool_use_id: null,
      } as never,
    );
    await flush();
    const [result] = harness.eventsOfType(
      session.id,
      'tool.result',
    ) as unknown as {
      content: string;
      truncated: boolean;
    }[];
    expect(result.truncated).toBe(true);
    expect(result.content).not.toContain(SECRET.slice(0, 5));
  });

  it('masks a received secret in every field of a tool input', async () => {
    const { session } = await granted();
    harness.runner.last.emit({
      type: 'assistant',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Bash',
            input: { id: SECRET, nested: { state: SECRET } },
          },
        ],
      },
      parent_tool_use_id: null,
    } as never);
    await flush();
    const call = harness
      .eventsOfType(session.id, 'tool.call')
      .find((event) => event.toolUseId === 'tool-1');
    expect(call?.input).toEqual({ id: '***', nested: { state: '***' } });
  });

  it('masks a received secret in the error of a failed process', async () => {
    const { session } = await granted();
    harness.runner.last.crash(new Error(`crashed with ${SECRET}`));
    await waitFor(
      () => harness.sessions.require(session.id).status === 'failed',
    );
    const lastError = harness.sessions.require(session.id).lastError ?? '';
    expect(lastError).toContain('crashed with ***');
  });

  it('masks events recorded for a session that is not in memory', async () => {
    const { session } = await granted();
    await harness.service.end(session.id);
    harness.service.forget(session.id);
    harness.service.recordEvent(session.id, {
      type: 'notice',
      level: 'info',
      text: `Committed ${SECRET}`,
    });
    const stored = new SessionEventRepository(harness.db).list(session.id);
    const texts = JSON.stringify(stored.map((entry) => entry.event));
    expect(texts).toContain('Committed ***');
    expect(texts).not.toContain(SECRET);
  });

  it('gives the engines no rule for a secret allowed for the session', async () => {
    harness.secrets.create({ name: 'API_TOKEN', value: SECRET });
    const { session, read } = await started();
    harness.approver.autoAnswer = { decision: 'allow', scope: 'session' };
    await read.handler({ name: 'API_TOKEN', reason: 'x' }, { toolUseId: 't1' });
    const stored = new SessionEventRepository(harness.db).list(session.id);
    expect(sessionAllows(stored).rules).toEqual([]);
  });
});
