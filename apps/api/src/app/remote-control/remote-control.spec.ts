import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type {
  RemoteEventsPage,
  RemoteSessionsResponse,
  ServerMessage,
  SessionEvent,
} from '@claude-remote-manager/shared-types';
import { LimitsService } from '../limits/limits.service';
import { SESSIONS_WS_PATH } from '../sessions/sessions.gateway';
import { waitFor } from '../sessions/testing/fake-agent';
import { startTestApp, type TestApp } from '../testing/test-app';
import { ANTHROPIC_API_URL } from './remote-control-client';
import { RemoteControlService } from './remote-control.service';
import { RemoteEventTranslator } from './remote-event-translator';
import { RemoteSession } from './remote-session';
import { remoteSessionDto } from './remote-session-row';
import { sseFrames } from './sse';
import {
  FAKE_SESSION,
  FakeAnthropic,
  remoteRow,
} from './testing/fake-anthropic';

const MESSAGE_ID = 'e63e53a0-c638-4b1f-a688-bc666d1e582a';

const assistant = (id: string, content: unknown[]) => ({
  type: 'assistant',
  uuid: `uuid-${id}`,
  parent_tool_use_id: null,
  session_id: FAKE_SESSION,
  message: { id, role: 'assistant', content },
});
const typed = (text: string, origin?: unknown) => ({
  type: 'user',
  uuid: MESSAGE_ID,
  parent_tool_use_id: null,
  message: { role: 'user', content: text },
  ...(origin ? { origin } : {}),
});
const approval = {
  type: 'control_request',
  request_id: 'request-1',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Bash',
    display_name: 'Bash',
    description: 'Create hello.txt',
    input: { command: 'touch hello.txt' },
    tool_use_id: 'toolu_1',
  },
};
const answered = (behavior: string) => ({
  type: 'control_response',
  response: {
    subtype: 'success',
    request_id: 'request-1',
    response: { behavior, message: 'Not now' },
  },
});
const turnResult = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'ok',
  duration_ms: 1200,
  num_turns: 1,
  total_cost_usd: 12,
  usage: { input_tokens: 3, output_tokens: 4 },
  modelUsage: {},
  queued_turn_count: 0,
  session_id: FAKE_SESSION,
};

describe('Remote session events', () => {
  it('shows what people typed, not what Claude Code generated', () => {
    const translator = new RemoteEventTranslator();
    expect(translator.translate(typed('Hello')).events).toEqual([
      { type: 'user.message', id: MESSAGE_ID, text: 'Hello' },
    ]);
    expect(
      translator.translate(typed('Hi', { kind: 'human' })).events,
    ).toHaveLength(1);
    expect(
      translator.translate(typed('Done', { kind: 'task-notification' })).events,
    ).toEqual([]);
  });

  it('follows an approval from the request to the answer', () => {
    const translator = new RemoteEventTranslator();
    const request = translator.translate(approval);
    expect(request.status).toBe('requires_action');
    expect(request.action).toEqual({
      description: 'Create hello.txt',
      tool: 'Bash',
    });
    expect(request.events[0]).toMatchObject({
      type: 'permission.request',
      toolUseId: 'toolu_1',
      sessionAllow: null,
    });
    // A message sent meanwhile does not answer it.
    expect(translator.translate(typed('Go ahead'))).toMatchObject({
      events: [{ type: 'user.message' }],
      status: null,
    });
    const answer = translator.translate(answered('deny'));
    expect(answer.status).toBe('running');
    expect(answer.events[0]).toMatchObject({
      type: 'permission.resolved',
      decision: 'deny',
      message: 'Not now',
    });
    // Answered already; other control messages are none of ours.
    expect(translator.translate(answered('allow')).events).toEqual([]);
  });

  it('cancels open approvals at the end of a turn', () => {
    const translator = new RemoteEventTranslator();
    translator.translate(approval);
    const end = translator.translate(turnResult);
    expect(end.status).toBe('idle');
    expect(end.events.map((event) => event.type)).toEqual([
      'permission.resolved',
      'turn.result',
    ]);
    expect(end.events[1]).toMatchObject({
      durationMs: 1200,
      usage: { inputTokens: 3, outputTokens: 4 },
    });
  });

  it('ends the turn also when details of it are missing', () => {
    const translator = new RemoteEventTranslator();
    translator.translate(approval);
    const end = translator.translate({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    });
    expect(end.status).toBe('idle');
    expect(end.events.map((event) => event.type)).toEqual([
      'permission.resolved',
      'turn.result',
      'error',
    ]);
  });

  it('ignores what it does not understand', () => {
    const translator = new RemoteEventTranslator();
    for (const payload of [
      {},
      { type: 'something_new' },
      { type: 'assistant' },
      { type: 'user', message: null },
      { type: 'system', subtype: 'background_tasks_changed' },
      { type: 'control_request' },
      { type: 'control_response', response: 'x' },
    ]) {
      expect(translator.translate(payload).events).toEqual([]);
    }
  });
});

describe('RemoteSession', () => {
  const NOW = Date.parse('2026-12-29T19:00:00Z');
  const follow = async (...frames: { event: string; data: unknown }[]) => {
    const session = new RemoteSession(
      {
        events: async () => ({ records: [], next: null }),
        stream: async function* (_account, _id, _sequence, signal) {
          for (const { event, data } of frames) {
            yield { event, data: JSON.stringify(data) };
          }
          await new Promise((resolve) =>
            signal.addEventListener('abort', resolve),
          );
        },
      },
      'main',
      FAKE_SESSION,
      remoteRow({ worker_status: 'running' }),
    );
    const states: string[] = [];
    session.subscribe((frame) => {
      if (frame.type !== 'remote.event') {
        states.push(frame.session.state);
      }
    });
    await session.start();
    await waitFor(() => states.length > 1);
    await new Promise((resolve) => setImmediate(resolve));
    return { session, state: () => states.at(-1) };
  };

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not let an older list undo what an event said', async () => {
    const { session, state } = await follow({
      event: 'client_event',
      data: { sequence_num: '1', payload: approval },
    });
    expect(state()).toBe('needs-you');
    const row = remoteRow({ worker_status: 'running' });
    session.update(row, NOW - 9000);
    expect(state()).toBe('needs-you');
    session.update(row, NOW + 6000);
    expect(state()).toBe('running');
    // Not in the list any more, e.g. archived.
    session.gone(NOW + 7000);
    expect(state()).toBe('offline');
    session.close();
  });

  it('does not let an older list undo what the stream described', async () => {
    const { session, state } = await follow({
      event: 'session_update',
      data: { worker_status: 'idle' },
    });
    expect(state()).toBe('ready');
    session.update(remoteRow({ worker_status: 'running' }), NOW - 1);
    expect(state()).toBe('ready');
    session.close();
  });
});

describe('Remote session rows', () => {
  it('describes a session', () => {
    expect(remoteSessionDto('main', remoteRow())).toEqual({
      id: FAKE_SESSION,
      accountId: 'main',
      title: 'Game server',
      state: 'ready',
      statusLine: 'Waits for the next step',
      pendingAction: null,
      model: 'claude-opus-5-6',
      context: { usedTokens: 1000, maxTokens: 200_000 },
      repository: 'acme/game',
      branch: 'main',
      url: 'https://claude.ai/code/session_01Fake',
      updatedAt: '2026-12-29T18:51:49.757Z',
    });
  });

  it('copes with missing fields and refuses odd IDs', () => {
    expect(remoteSessionDto('main', { id: FAKE_SESSION })).toMatchObject({
      title: null,
      state: 'offline',
      context: null,
      repository: null,
    });
    expect(remoteSessionDto('main', { id: '../x' })).toBeNull();
    expect(remoteSessionDto('main', {})).toBeNull();
  });
});

describe('sseFrames', () => {
  const stream = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });

  it('reads frames however they are cut', async () => {
    const frames = [];
    for await (const frame of sseFrames(
      stream(':keep', 'alive\n\nev', 'ent: a\nda', 'ta: {"x"', ':1}\n', '\n'),
      1000,
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual([
      { event: null, data: null },
      { event: 'a', data: '{"x":1}' },
    ]);
  });

  it('gives up a silent connection', async () => {
    const silent = new ReadableStream<Uint8Array>();
    await expect(sseFrames(silent, 20).next()).rejects.toThrow('silent');
  });
});

describe('Remote Control', () => {
  let anthropic: FakeAnthropic;
  let testApp: TestApp;
  let api: string;
  let sockets: WebSocket[];

  const login = (token: string, expiresAt = Date.now() + 3_600_000) => {
    const dir = join(testApp.dir, 'claude');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: token,
          expiresAt,
          scopes: ['user:sessions:claude_code'],
        },
      }),
    );
  };
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${api}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
  const list = async () =>
    (await (await call('GET', '/sessions')).json()) as RemoteSessionsResponse;
  const enable = (enabled = true) => call('PATCH', '/settings', { enabled });

  /** A WebSocket client with the frames it got. */
  const connect = async () => {
    const socket = new WebSocket(`ws://${testApp.host}${SESSIONS_WS_PATH}`);
    sockets.push(socket);
    const frames: ServerMessage[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
    await new Promise((resolve) => socket.once('open', resolve));
    const of = <T extends ServerMessage['type']>(type: T) =>
      frames.filter(
        (frame): frame is Extract<ServerMessage, { type: T }> =>
          frame.type === type,
      );
    const send = (type: string, requestId = 'r') =>
      socket.send(
        JSON.stringify({
          type,
          accountId: 'main',
          sessionId: FAKE_SESSION,
          requestId,
        }),
      );
    return { socket, of, send };
  };
  const texts = (events: SessionEvent[]) =>
    events.flatMap((event) =>
      event.type === 'user.message' || event.type === 'assistant.text'
        ? [event.text]
        : [],
    );

  beforeEach(async () => {
    sockets = [];
    anthropic = new FakeAnthropic();
    const url = await anthropic.start();
    testApp = await startTestApp(
      {},
      {
        configure: (builder) =>
          builder.overrideProvider(ANTHROPIC_API_URL).useValue(url),
      },
    );
    testApp.claudeCli.statuses.set(join(testApp.dir, 'claude'), {
      loggedIn: true,
      email: null,
      organization: null,
      subscriptionType: null,
      loginExpiresAt: null,
    });
    await call2('/api/accounts/main/refresh');
    api = `http://${testApp.host}/api/remote-control`;
    login('token-1');
  });
  /** Any request that makes the app read the login state again. */
  const call2 = async (path: string) => {
    await fetch(`http://${testApp.host}${path}`, { method: 'POST' });
  };

  afterEach(async () => {
    sockets.forEach((socket) => socket.terminate());
    await testApp.close();
    await anthropic.stop();
  });

  it('is off by default and asks Anthropic nothing then', async () => {
    expect(await list()).toEqual({
      enabled: false,
      sessions: [],
      problems: [],
    });
    const response = await call(
      'POST',
      `/accounts/main/sessions/${FAKE_SESSION}/messages`,
      { id: MESSAGE_ID, text: 'Hi' },
    );
    expect(response.status).toBe(409);
    expect(anthropic.requests).toEqual([]);
  });

  it('lists connected Remote Control sessions only', async () => {
    anthropic.rows = [
      remoteRow(),
      remoteRow({ id: 'cse_cloud', environment_kind: 'anthropic_cloud' }),
      remoteRow({ id: 'cse_gone', connection_status: 'disconnected' }),
      remoteRow({ id: 'cse_old', status: 'archived' }),
    ];
    expect((await enable()).status).toBe(200);
    const { enabled, sessions, problems } = await list();
    expect(enabled).toBe(true);
    expect(problems).toEqual([]);
    expect(sessions.map((session) => session.id)).toEqual([FAKE_SESSION]);
    // Asked again right away: from the cache.
    await list();
    expect(anthropic.requests).toHaveLength(1);
  });

  it('has Claude Code renew an expired login', async () => {
    login('old', Date.now() - 1000);
    const readNow = jest
      .spyOn(testApp.app.get(LimitsService).account('main'), 'readNow')
      .mockImplementation(async () => {
        login('token-1');
        return true;
      });
    await enable();
    expect((await list()).sessions).toHaveLength(1);
    expect(readNow).toHaveBeenCalledTimes(1);
    expect(anthropic.requests.map((request) => request.token)).toEqual([
      'token-1',
    ]);
  });

  it('names the account whose login does not work, without its token', async () => {
    login('secret-token');
    jest
      .spyOn(testApp.app.get(LimitsService).account('main'), 'readNow')
      .mockResolvedValue(false);
    await enable();
    const { sessions, problems } = await list();
    expect(sessions).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ accountId: 'main', problem: 'login' });
    expect(JSON.stringify(problems)).not.toContain('secret-token');
  });

  it('tells a refusal from an answer it does not know', async () => {
    await enable();
    anthropic.failWith = 403;
    expect((await list()).problems[0]).toMatchObject({
      problem: 'refused',
      message: expect.stringContaining('Not today'),
    });
    anthropic.failWith = null;
    anthropic.rows = 'new format' as never;
    await enable(false); // forgets the cached answer
    await enable();
    expect((await list()).problems[0]).toMatchObject({
      problem: 'unsupported',
    });
  });

  it('shows the history, streams live and sends messages', async () => {
    anthropic.add(typed('First'), 'client');
    anthropic.add(assistant('m1', [{ type: 'text', text: 'Hello there' }]));
    await enable();
    const client = await connect();
    client.send('remote.subscribe');
    await waitFor(() => client.of('remote.history').length === 1);
    const [history] = client.of('remote.history');
    expect(texts(history.events)).toEqual(['First', 'Hello there']);
    expect(history.before).toBeNull();
    await waitFor(() =>
      client.of('remote.state').some((state) => state.connection === 'live'),
    );

    const sent = await call(
      'POST',
      `/accounts/main/sessions/${FAKE_SESSION}/messages`,
      { id: MESSAGE_ID, text: 'Go on' },
    );
    expect(sent.status).toBe(204);
    expect(anthropic.sent).toEqual([
      {
        session_id: FAKE_SESSION,
        events: [
          {
            payload: {
              type: 'user',
              uuid: MESSAGE_ID,
              session_id: FAKE_SESSION,
              parent_tool_use_id: null,
              message: { role: 'user', content: 'Go on' },
            },
          },
        ],
      },
    ]);
    await waitFor(() => client.of('remote.event').length === 1);
    expect(client.of('remote.event')[0].event).toMatchObject({
      type: 'user.message',
      id: MESSAGE_ID,
      text: 'Go on',
    });
    expect(client.of('remote.state').at(-1)?.session.state).toBe('running');

    // Text while it is written, then an approval.
    for (const event of [
      { type: 'message_start', message: { id: 'm2' } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Wri' },
      },
    ]) {
      anthropic.frame('ephemeral_event', {
        payload: { type: 'stream_event', parent_tool_use_id: null, event },
      });
    }
    anthropic.add(approval);
    await waitFor(
      () => client.of('remote.state').at(-1)?.session.state === 'needs-you',
    );
    expect(client.of('remote.state').at(-1)?.session.pendingAction).toBe(
      'Create hello.txt',
    );
    expect(client.of('remote.event').map(({ event }) => event.type)).toEqual([
      'user.message',
      'assistant.delta',
      'permission.request',
    ]);
  });

  it('goes on where it was after an interruption, once for all clients', async () => {
    anthropic.add(typed('First'), 'client');
    await enable();
    const [first, second] = [await connect(), await connect()];
    first.send('remote.subscribe');
    second.send('remote.subscribe');
    await waitFor(
      () =>
        second.of('remote.history').length === 1 && anthropic.openStreams === 1,
    );
    anthropic.dropStreams();
    // While nobody listens: comes with the next connection.
    anthropic.add(assistant('m1', [{ type: 'text', text: 'Missed' }]));
    await waitFor(() => second.of('remote.event').length === 1);
    expect(texts(second.of('remote.event').map(({ event }) => event))).toEqual([
      'Missed',
    ]);
    expect(
      second
        .of('remote.state')
        .some((state) => state.connection === 'reconnecting'),
    ).toBe(true);
    expect(first.of('remote.event')).toHaveLength(1);
  });

  it('sends nothing to a client that left while the history loaded', async () => {
    await enable();
    const [left, stays] = [await connect(), await connect()];
    left.send('remote.subscribe');
    left.send('remote.unsubscribe');
    stays.send('remote.subscribe');
    await waitFor(
      () =>
        stays.of('remote.history').length === 1 && anthropic.openStreams === 1,
    );
    anthropic.add(assistant('m1', [{ type: 'text', text: 'News' }]));
    await waitFor(() => stays.of('remote.event').length === 1);
    expect(left.of('remote.history')).toEqual([]);
    expect(left.of('remote.event')).toEqual([]);
    // Back again: subscribed as if for the first time.
    left.send('remote.subscribe');
    await waitFor(() => left.of('remote.history').length === 1);
  });

  it('pages back through older events', async () => {
    anthropic.pageSize = 2;
    for (const text of ['one', 'two', 'three']) {
      anthropic.add(typed(text), 'client');
    }
    await enable();
    const client = await connect();
    client.send('remote.subscribe');
    await waitFor(() => client.of('remote.history').length === 1);
    const [history] = client.of('remote.history');
    expect(texts(history.events)).toEqual(['two', 'three']);
    const response = await call(
      'GET',
      `/accounts/main/sessions/${FAKE_SESSION}/events?before=${history.before}`,
    );
    const page = (await response.json()) as RemoteEventsPage;
    expect(texts(page.events)).toEqual(['one']);
    expect(page.before).toBeNull();
    expect(page.events[0].seq).toBeLessThan(history.events[0].seq);
  });

  it('shows no approval of an older page as open', async () => {
    anthropic.pageSize = 2;
    for (const payload of [typed('one'), approval, answered('allow')]) {
      anthropic.add(payload);
    }
    anthropic.add(typed('two'), 'client');
    await enable();
    const response = await call(
      'GET',
      `/accounts/main/sessions/${FAKE_SESSION}/events?before=2`,
    );
    const page = (await response.json()) as RemoteEventsPage;
    expect(page.events.map((event) => event.type)).toEqual(['user.message']);
  });

  it('keeps trying while an expired login cannot be renewed', async () => {
    login('old', Date.now() - 1000);
    jest
      .spyOn(testApp.app.get(LimitsService).account('main'), 'readNow')
      .mockResolvedValue(false);
    await enable();
    expect((await list()).problems).toMatchObject([{ problem: 'unreachable' }]);
    expect(anthropic.requests).toEqual([]);
  });

  it('sends nothing any more once it is turned off', async () => {
    await enable();
    const service = testApp.app.get(RemoteControlService);
    const sending = service.send('main', FAKE_SESSION, {
      id: MESSAGE_ID,
      text: 'Go on',
    });
    service.updateSettings({ enabled: false });
    await expect(sending).rejects.toThrow('turned off');
    expect(anthropic.sent).toEqual([]);
  });

  it('ends what it follows when it is turned off', async () => {
    await enable();
    const client = await connect();
    client.send('remote.subscribe');
    await waitFor(() => anthropic.openStreams === 1);
    await enable(false);
    await waitFor(() => anthropic.openStreams === 0);
    expect(client.of('remote.state').at(-1)).toMatchObject({
      connection: 'ended',
      message: expect.stringContaining('turned off'),
    });
  });

  it('refuses sessions and accounts it does not know', async () => {
    await enable();
    const path = (account: string, id: string) =>
      `/accounts/${account}/sessions/${id}/messages`;
    const body = { id: MESSAGE_ID, text: 'Hi' };
    const status = async (account: string, id: string, data: unknown = body) =>
      (await call('POST', path(account, id), data)).status;
    expect(await status('nobody', FAKE_SESSION)).toBe(404);
    expect(await status('main', 'cse_other')).toBe(404);
    expect(await status('main', '..%2F..%2Fme')).toBe(400);
    expect(await status('main', FAKE_SESSION, { ...body, text: ' ' })).toBe(
      400,
    );
    expect(await status('main', FAKE_SESSION, { ...body, id: 'x' })).toBe(400);
    // Cloud sessions are not Remote Control sessions.
    anthropic.rows = [remoteRow({ environment_kind: 'anthropic_cloud' })];
    await enable(false);
    await enable();
    expect(await status('main', FAKE_SESSION)).toBe(404);
    const older = await call(
      'GET',
      `/accounts/main/sessions/${FAKE_SESSION}/events?before=1`,
    );
    expect(older.status).toBe(404);
    expect(anthropic.sent).toEqual([]);
  });
});
