import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import type {
  AccountDto,
  AccountListResponse,
  ChromeBrowsersResponse,
  ServerMessage,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { DATABASE, type AppDatabase } from '../db/database';
import { SESSIONS_WS_PATH } from '../sessions/sessions.gateway';
import { ChromeBrowserRepository } from './chrome-browser.repository';
import { startTestApp, type TestApp } from '../testing/test-app';
import {
  flush,
  resultMessage,
  waitFor,
  type FakeAgentRunner,
} from '../sessions/testing/fake-agent';
import {
  chromeBrowserTool,
  parseBrowserList,
  parseSelectedName,
  selectedDeviceId,
} from './chrome-tool-results';
import { pairedOf } from './chrome-browsers.service';

const TOOL = 'mcp__claude-in-chrome__';
const LAPTOP = 'a1b2c3d4-0000-4000-8000-00000000c21e';
const DEVBOX = 'e5f6a7b8-0000-4000-8000-000000007b44';

/** A `list_connected_browsers` result as Claude Code writes it. */
function listResult(inUse: string | null): string {
  return JSON.stringify([
    {
      deviceId: LAPTOP,
      name: 'Work laptop',
      osPlatform: 'Windows',
      isLocal: false,
      ...(inUse === LAPTOP ? { inUse: true } : {}),
    },
    {
      deviceId: DEVBOX,
      name: 'Devbox Chrome',
      osPlatform: 'Linux',
      isLocal: true,
      ...(inUse === DEVBOX ? { inUse: true } : {}),
    },
  ]);
}

describe('Claude in Chrome tool results', () => {
  it('knows the browser tools only', () => {
    expect(chromeBrowserTool(`${TOOL}list_connected_browsers`)).toBe(
      'list_connected_browsers',
    );
    expect(chromeBrowserTool(`${TOOL}select_browser`)).toBe('select_browser');
    expect(chromeBrowserTool(`${TOOL}switch_browser`)).toBe('switch_browser');
    expect(chromeBrowserTool(`${TOOL}navigate`)).toBeNull();
    expect(chromeBrowserTool('list_connected_browsers')).toBeNull();
  });

  it('reads the list and the browser in use, with the hint text after it', () => {
    const parsed = parseBrowserList(
      `${listResult(DEVBOX)}\n2 browsers are connected; "Devbox Chrome" (deviceId ${DEVBOX}) is the one in use for this session.`,
    );
    expect(parsed).toEqual({
      browsers: [
        { deviceId: LAPTOP, name: 'Work laptop', osPlatform: 'Windows' },
        { deviceId: DEVBOX, name: 'Devbox Chrome', osPlatform: 'Linux' },
      ],
      inUse: { deviceId: DEVBOX, name: 'Devbox Chrome', osPlatform: 'Linux' },
    });
    expect(parseBrowserList('[]')).toEqual({ browsers: [], inUse: null });
  });

  it('ignores what is not a list', () => {
    expect(parseBrowserList('Browser extension is not connected.')).toBeNull();
    expect(parseBrowserList('[not json')).toBeNull();
    expect(parseBrowserList('{"a":1}')).toBeNull();
    expect(
      parseBrowserList(JSON.stringify([{ name: 'no id' }, 3, null])),
    ).toEqual({ browsers: [], inUse: null });
  });

  it('reads the picked name and device ID', () => {
    expect(parseSelectedName('Selected browser "Work laptop".')).toBe(
      'Work laptop',
    );
    expect(parseSelectedName('No browser responded within the timeout.')).toBe(
      null,
    );
    expect(selectedDeviceId({ deviceId: LAPTOP })).toBe(LAPTOP);
    expect(selectedDeviceId({})).toBeNull();
    expect(selectedDeviceId('x')).toBeNull();
  });

  it('reads the browser remembered in the state file', () => {
    expect(
      pairedOf({
        chromeExtension: { pairedDeviceId: LAPTOP, pairedDeviceName: 'Work' },
      }),
    ).toEqual({ deviceId: LAPTOP, name: 'Work' });
    expect(pairedOf({ chromeExtension: { pairedDeviceId: LAPTOP } })).toEqual({
      deviceId: LAPTOP,
      name: null,
    });
    expect(pairedOf({ chromeExtension: null })).toBeNull();
    expect(pairedOf({})).toBeNull();
  });
});

describe('Claude in Chrome browsers', () => {
  let testApp: TestApp;
  let runner: FakeAgentRunner;
  let url: string;

  beforeEach(async () => {
    testApp = await startTestApp({ chromeBridge: true });
    runner = testApp.runner;
    url = `http://${testApp.host}`;
  });

  afterEach(() => testApp.close());

  let projects = 0;
  const createSession = async (accountId?: string): Promise<SessionDto> => {
    const runs = runner.runs.length;
    const response = await fetch(`${url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Open a page',
        newProject: { name: `project-${++projects}` },
        ...(accountId ? { accountId } : {}),
      }),
    });
    expect(response.status).toBe(201);
    await waitFor(() => runner.runs.length > runs);
    await flush();
    return (await response.json()) as SessionDto;
  };

  const chrome = async (): Promise<ChromeBrowsersResponse> =>
    (await (await fetch(`${url}/api/chrome`)).json()) as ChromeBrowsersResponse;

  const session = async (id: string): Promise<SessionDto> =>
    (await (await fetch(`${url}/api/sessions/${id}`)).json()) as SessionDto;

  /** A browser tool call of the session's last process and its result. */
  const call = (
    run: (typeof runner.runs)[number],
    id: string,
    tool: string,
    input: unknown,
    result: string,
    isError = false,
  ) => {
    run.emit(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: `m-${id}`,
          content: [{ type: 'tool_use', id, name: `${TOOL}${tool}`, input }],
        },
      },
      {
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: id,
              is_error: isError,
              content: [{ type: 'text', text: result }],
            },
          ],
        },
      },
    );
  };

  it('is on with the bridge and knows nothing at first', async () => {
    const response = await chrome();
    expect(response.enabled).toBe(true);
    expect(response.accounts.every((account) => account.list === null)).toBe(
      true,
    );
    const created = await createSession();
    expect(created.chromeBrowser).toBeNull();
  });

  it('keeps the latest list per account and the browser per session', async () => {
    const first = await createSession();
    const second = await createSession();
    const [firstRun, secondRun] = runner.runs;

    call(firstRun, 't1', 'list_connected_browsers', {}, listResult(DEVBOX));
    await waitFor(async () => (await session(first.id)).chromeBrowser != null);
    expect((await session(first.id)).chromeBrowser).toMatchObject({
      deviceId: DEVBOX,
      name: 'Devbox Chrome',
    });
    const [account] = (await chrome()).accounts.filter((a) => a.list);
    expect(account.accountId).toBe('main');
    expect(account.list?.browsers.map((b) => b.name)).toEqual([
      'Work laptop',
      'Devbox Chrome',
    ]);

    // Another session of the account picks another browser: the list is
    // the account's, the browser in use each session's own.
    call(
      secondRun,
      't2',
      'select_browser',
      { deviceId: LAPTOP },
      'Selected browser "Work laptop".',
    );
    await waitFor(async () => (await session(second.id)).chromeBrowser != null);
    expect((await session(second.id)).chromeBrowser).toMatchObject({
      deviceId: LAPTOP,
      name: 'Work laptop',
    });
    expect((await session(first.id)).chromeBrowser?.deviceId).toBe(DEVBOX);

    // switch_browser only names it: the ID comes from the list.
    call(
      firstRun,
      't3',
      'switch_browser',
      {},
      'Selected browser "Work laptop".',
    );
    await waitFor(
      async () => (await session(first.id)).chromeBrowser?.deviceId === LAPTOP,
    );

    // An empty list replaces the old one.
    call(secondRun, 't4', 'list_connected_browsers', {}, '[]');
    await waitFor(async () =>
      (await chrome()).accounts.some((a) => a.list?.browsers.length === 0),
    );
  });

  it('ignores failed calls and other tools', async () => {
    const created = await createSession();
    const [run] = runner.runs;
    call(run, 't1', 'list_connected_browsers', {}, listResult(LAPTOP), true);
    call(run, 't2', 'navigate', { url: 'x' }, listResult(LAPTOP));
    call(
      run,
      't3',
      'select_browser',
      { deviceId: LAPTOP },
      `No connected browser has deviceId "${LAPTOP}".`,
    );
    // A call that counts, after them: the ones before changed nothing.
    call(
      run,
      't4',
      'select_browser',
      { deviceId: DEVBOX },
      'Selected browser "Devbox Chrome".',
    );
    await waitFor(
      async () => (await session(created.id)).chromeBrowser != null,
    );
    expect((await session(created.id)).chromeBrowser?.deviceId).toBe(DEVBOX);
    expect((await chrome()).accounts.every((a) => a.list === null)).toBe(true);
  });

  it('shows the browser Claude Code remembers for the account', async () => {
    const file = join(testApp.dir, 'claude', '.claude.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        chromeExtension: {
          pairedDeviceId: LAPTOP,
          pairedDeviceName: 'Work laptop',
        },
      }),
    );
    const response = await chrome();
    expect(response.accounts.map((account) => account.paired)).toContainEqual({
      deviceId: LAPTOP,
      name: 'Work laptop',
    });
  });

  /** Adds a logged-in Claude account (as in the UI). */
  const addAccount = async (name: string): Promise<AccountDto> => {
    const post = (path: string, body: unknown) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const accounts = async () =>
      (
        (await (
          await fetch(`${url}/api/accounts`)
        ).json()) as AccountListResponse
      ).accounts;
    const created = (await (
      await post('/api/accounts', { name })
    ).json()) as AccountDto;
    const login = testApp.claudeCli.logins.at(-1);
    if (!login) {
      throw new Error('no login started');
    }
    login.showUrl('https://claude.com/cai/oauth/authorize?code=true');
    await waitFor(
      async () =>
        (await accounts()).find((a) => a.id === created.id)?.login?.status ===
        'waiting',
    );
    await post(`/api/accounts/${created.id}/login/code`, { code: 'a#b' });
    testApp.claudeCli.statuses.set(login.account.configDir, {
      loggedIn: true,
      email: 'work@example.test',
      organization: null,
      subscriptionType: 'max',
      loginExpiresAt: null,
    });
    login.finish();
    await waitFor(
      async () =>
        (await accounts()).find((a) => a.id === created.id)?.login?.status ===
        'done',
    );
    return created;
  };

  it('keeps the lists of the accounts apart, across restarts, until an account goes', async () => {
    const work = await addAccount('Work');
    const main = await createSession('main');
    const mainRun = runner.last;
    const other = await createSession(work.id);
    const workRun = runner.last;

    call(mainRun, 't1', 'list_connected_browsers', {}, listResult(DEVBOX));
    call(workRun, 't2', 'list_connected_browsers', {}, '[]');
    const lists = async () =>
      new Map(
        (await chrome()).accounts.map((a) => [
          a.accountId,
          a.list?.browsers.map((b) => b.name) ?? null,
        ]),
      );
    await waitFor(async () => (await lists()).get(work.id) != null);
    await waitFor(async () => (await lists()).get('main') != null);
    expect(await lists()).toEqual(
      new Map([
        ['main', ['Work laptop', 'Devbox Chrome']],
        [work.id, []],
      ]),
    );
    expect((await session(main.id)).chromeBrowser?.deviceId).toBe(DEVBOX);
    expect((await session(other.id)).chromeBrowser).toBeNull();

    // A new repository (as after a restart) reads the same.
    const restarted = new ChromeBrowserRepository(
      testApp.app.get<AppDatabase>(DATABASE),
    );
    expect(restarted.list('main')?.browsers).toHaveLength(2);
    expect(restarted.list(work.id)?.browsers).toEqual([]);
    expect(restarted.forSession(main.id)?.deviceId).toBe(DEVBOX);

    // A removed account's list goes with it.
    await fetch(`${url}/api/sessions/${other.id}/end`, { method: 'POST' });
    const removed = await fetch(`${url}/api/accounts/${work.id}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(204);
    expect([...(await lists()).keys()]).toEqual(['main']);
    expect(
      new ChromeBrowserRepository(testApp.app.get<AppDatabase>(DATABASE)).list(
        work.id,
      ),
    ).toBeNull();
  });

  it('tells the clients about a new list', async () => {
    const received: ServerMessage[] = [];
    const socket = new WebSocket(`ws://${testApp.host}${SESSIONS_WS_PATH}`);
    socket.on('message', (data) =>
      received.push(JSON.parse(data.toString()) as ServerMessage),
    );
    await new Promise((resolve) => socket.once('open', resolve));
    try {
      await createSession();
      call(runner.last, 't1', 'list_connected_browsers', {}, listResult(null));
      await waitFor(() =>
        received.some((message) => message.type === 'chrome.browsers'),
      );
      const frame = received.find(
        (message) => message.type === 'chrome.browsers',
      );
      expect(frame).toMatchObject({
        type: 'chrome.browsers',
        account: { accountId: 'main', list: { browsers: [{}, {}] } },
      });
    } finally {
      socket.close();
    }
  });

  it('reports the account of the process besides the browser it used', async () => {
    const work = await addAccount('Work');
    const created = await createSession('main');
    const run = runner.last;
    call(run, 't1', 'list_connected_browsers', {}, listResult(DEVBOX));
    await waitFor(
      async () => (await session(created.id)).chromeBrowser != null,
    );
    expect(await session(created.id)).toMatchObject({
      chromeAccountId: 'main',
      chromeBrowser: { accountId: 'main', deviceId: DEVBOX },
    });
    run.emit(resultMessage(1, 0.001));
    // Without a process no account of a process (the web app then takes
    // the session's own).
    await fetch(`${url}/api/sessions/${created.id}/end`, { method: 'POST' });
    await waitFor(
      async () => (await session(created.id)).chromeAccountId === null,
    );

    const changed = await fetch(`${url}/api/sessions/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: work.id }),
    });
    expect(changed.status).toBe(200);
    expect((await session(created.id)).chromeAccountId).toBeNull();
    const runs = runner.runs.length;
    await fetch(`${url}/api/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Go on' }),
    });
    await waitFor(() => runner.runs.length > runs);
    await waitFor(
      async () => (await session(created.id)).chromeAccountId === work.id,
    );
    // Still the old account's: the session view does not count it.
    expect((await session(created.id)).chromeBrowser?.accountId).toBe('main');
  });
});
