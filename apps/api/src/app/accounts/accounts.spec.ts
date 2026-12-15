import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  AccountDto,
  AccountListResponse,
  EnvironmentListResponse,
  PreviewDto,
  SessionDto,
} from '@claude-remote-manager/shared-types';
import { LimitsService } from '../limits/limits.service';
import { PreviewsService } from '../previews/previews.service';
import { eq } from 'drizzle-orm';
import { DATABASE, type AppDatabase } from '../db/database';
import { accounts } from '../db/schema';
import { claudeRateLimit } from '../agent/claude-events';
import { SessionRepository } from '../sessions/session.repository';
import {
  ACCOUNT_PROCESS_PREVIEWS_ENDED,
  BACKGROUND_TASKS_ENDED,
  LIMIT_SWITCH_CONTINUE_TEXT,
  limitSwitchNotice,
  limitThresholdNotice,
  SessionsService,
} from '../sessions/sessions.service';
import { AccountsService, LOGIN_STALE_MS } from './accounts.service';
import { resultMessage, waitFor } from '../sessions/testing/fake-agent';
import { rawRequest, startTestApp, type TestApp } from '../testing/test-app';

describe('accounts', () => {
  let app: TestApp;
  let mainDir: string;

  beforeEach(async () => {
    app = await startTestApp();
    mainDir = join(app.dir, 'claude');
  });
  afterEach(() => app.close());

  const call = (method: string, path: string, body?: unknown) =>
    rawRequest(
      app.port,
      method,
      path,
      body === undefined ? {} : { 'content-type': 'application/json' },
      body === undefined ? undefined : JSON.stringify(body),
    );
  const list = async () =>
    (await call('GET', '/api/accounts')).json<AccountListResponse>().accounts;
  const loggedIn = (email: string) => ({
    loggedIn: true,
    email,
    organization: null,
    subscriptionType: 'max',
    loginExpiresAt: null,
  });

  /** Adds an account through the login in the UI. */
  const addAccount = async (name: string, email: string) => {
    const created = (
      await call('POST', '/api/accounts', { name })
    ).json<AccountDto>();
    const login = app.claudeCli.logins.at(-1);
    if (!login) {
      throw new Error('no login started');
    }
    login.showUrl('https://claude.com/cai/oauth/authorize?code=true');
    await waitFor(
      async () =>
        (await list()).find((a) => a.id === created.id)?.login?.status ===
        'waiting',
    );
    const coded = await call('POST', `/api/accounts/${created.id}/login/code`, {
      code: 'abc#def',
    });
    expect(coded.status).toBe(201);
    expect(login.codes).toEqual(['abc#def']);
    app.claudeCli.statuses.set(login.account.configDir, loggedIn(email));
    login.finish();
    await waitFor(
      async () =>
        (await list()).find((a) => a.id === created.id)?.login?.status ===
        'done',
    );
    return created;
  };

  it('lists the main account with its login state', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const [main] = await list();
    expect(main).toMatchObject({
      id: 'main',
      main: true,
      isDefault: true,
      loggedIn: true,
      email: 'main@example.test',
      subscriptionType: 'max',
      limits: { accountId: 'main', windows: [] },
    });
    app.app
      .get(LimitsService)
      .account('main')
      .updateFromRateLimit(
        claudeRateLimit({
          status: 'rejected',
          rateLimitType: 'five_hour',
        }),
      );
    // The main account cannot be removed, only logged out.
    expect((await call('DELETE', '/api/accounts/main')).status).toBe(409);
    expect((await call('POST', '/api/accounts/main/logout')).status).toBe(201);
    expect(app.claudeCli.logouts).toEqual([mainDir]);
    // The limits went with the login.
    expect(app.app.get(LimitsService).get('main').windows).toEqual([]);
    expect((await list())[0].loggedIn).toBe(false);
  });

  it('adds an account with its own login and shared configuration', async () => {
    mkdirSync(join(mainDir, 'skills'), { recursive: true });
    writeFileSync(join(mainDir, 'settings.json'), '{}');
    writeFileSync(
      join(mainDir, '.claude.json'),
      JSON.stringify({
        mcpServers: { docs: { command: 'docs' } },
        userID: 'x',
      }),
    );
    writeFileSync(join(mainDir, '.credentials.json'), '{}');

    const account = await addAccount('Work', 'work@example.test');
    const [, added] = await list();
    expect(added).toMatchObject({
      id: account.id,
      name: 'Work',
      main: false,
      isDefault: false,
      loggedIn: true,
      email: 'work@example.test',
      position: 1,
      login: { status: 'done', error: null },
    });

    const dir = app.claudeCli.logins[0].account.configDir;
    expect(dir).toBe(join(mainDir, 'crm-accounts', account.id));
    expect(app.claudeCli.logins[0].account.main).toBe(false);
    // Shared through symlinks; the login and state file are its own.
    expect(readlinkSync(join(dir, 'settings.json'))).toBe(
      join('..', '..', 'settings.json'),
    );
    expect(lstatSync(join(dir, 'projects')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, 'skills')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, '.credentials.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8'))).toEqual(
      {
        mcpServers: { docs: { command: 'docs' } },
      },
    );

    // Renamed, made the default, moved to the front.
    await call('PATCH', `/api/accounts/${account.id}`, {
      name: 'Work (Max)',
      isDefault: true,
    });
    await call('PUT', '/api/accounts/order', { ids: [account.id, 'main'] });
    expect((await list()).map((a) => [a.name, a.isDefault])).toEqual([
      ['Work (Max)', true],
      ['Claude', false],
    ]);
    expect(
      (await call('PUT', '/api/accounts/order', { ids: ['main'] })).status,
    ).toBe(400);
  });

  it('reports a failed or cancelled login', async () => {
    const created = (
      await call('POST', '/api/accounts', { name: 'Other' })
    ).json<AccountDto>();
    expect(
      (
        await call('POST', `/api/accounts/${created.id}/login/code`, {
          code: 'x',
        })
      ).status,
    ).toBe(409);
    app.claudeCli.logins[0].finish('Invalid code');
    await waitFor(async () => (await list())[1].login?.status === 'failed');
    expect((await list())[1].login?.error).toBe('Invalid code');

    await call('POST', `/api/accounts/${created.id}/login`);
    expect(app.claudeCli.logins).toHaveLength(2);
    await call('DELETE', `/api/accounts/${created.id}/login`);
    expect(app.claudeCli.logins[1].cancelled).toBe(true);
    expect((await list())[1].login).toBeNull();
  });

  it('runs sessions with their account and switches it', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const account = await addAccount('Work', 'work@example.test');
    const dir = join(mainDir, 'crm-accounts', account.id);

    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        accountId: account.id,
      })
    ).json<SessionDto>();
    expect(session.accountId).toBe(account.id);
    await waitFor(() => app.runner.runs.length === 1);
    expect(app.runner.last.options.account).toEqual({
      configDir: dir,
      main: false,
    });

    // Without a choice: the default account, unless its limit is exhausted.
    const plain = (
      await call('POST', '/api/sessions', { prompt: 'Hi', scratch: true })
    ).json<SessionDto>();
    expect(plain.accountId).toBe('main');
    app.app
      .get(LimitsService)
      .account('main')
      .updateFromRateLimit(
        claudeRateLimit({
          status: 'rejected',
          rateLimitType: 'five_hour',
          resetsAt: Date.now() / 1000 + 3600,
        }),
      );
    const avoiding = (
      await call('POST', '/api/sessions', { prompt: 'Hi', scratch: true })
    ).json<SessionDto>();
    expect(avoiding.accountId).toBe(account.id);

    // Switched: stored now, used by the next process.
    const switched = await call('PATCH', `/api/sessions/${session.id}`, {
      accountId: 'main',
    });
    expect(switched.json<SessionDto>().accountId).toBe('main');
    expect(
      (
        await call('PATCH', `/api/sessions/${session.id}`, {
          accountId: 'nope',
        })
      ).status,
    ).toBe(400);

    // Removed: its sessions fall back to the default account.
    await call('PATCH', `/api/sessions/${session.id}`, {
      accountId: account.id,
    });
    // Not while a running process uses it.
    expect((await call('DELETE', `/api/accounts/${account.id}`)).status).toBe(
      409,
    );
    await call('POST', `/api/sessions/${session.id}/end`);
    await call('POST', `/api/sessions/${avoiding.id}/end`);
    let status = 0;
    await waitFor(async () => {
      status = (await call('DELETE', `/api/accounts/${account.id}`)).status;
      return status !== 409;
    });
    expect(status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    const after = (
      await call('GET', `/api/sessions/${session.id}`)
    ).json<SessionDto>();
    expect(after.accountId).toBeNull();
    expect((await list()).map((a) => a.id)).toEqual(['main']);
  });

  it('continues a session waiting for its limit as soon as it switches to an account with room', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const account = await addAccount('Work', 'work@example.test');
    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        accountId: 'main',
      })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    const resetsAt = Date.now() + 5 * 3_600_000;
    app.runner.last.emit(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          resetsAt: Math.floor(resetsAt / 1000),
          rateLimitType: 'five_hour',
        },
      },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        error: 'rate_limit',
        message: {
          id: 'limit',
          content: [{ type: 'text', text: "You've hit your 5-hour limit" }],
        },
      },
      resultMessage(1, 0, {
        is_error: true,
        result: "You've hit your 5-hour limit",
      }),
    );
    const get = async () =>
      (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>();
    await waitFor(async () => (await get()).waitingFor === 'limit');

    // The other account has room (the probe answers for it).
    app.runner.probeUsage = () =>
      ({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 10, resets_at: null },
          seven_day: null,
          seven_day_opus: null,
          seven_day_sonnet: null,
          seven_day_oauth_apps: null,
        },
      }) as never;
    await call('PATCH', `/api/sessions/${session.id}`, {
      accountId: account.id,
    });
    await waitFor(() => app.runner.runs.length === 2);
    expect(app.runner.last.options.account).toEqual({
      configDir: join(mainDir, 'crm-accounts', account.id),
      main: false,
    });
    expect((await get()).waitingFor).not.toBe('limit');
  });

  it('validates a change completely before writing it', async () => {
    const account = await addAccount('Work', 'work@example.test');
    const response = await call('PATCH', `/api/accounts/${account.id}`, {
      name: 'Renamed',
      isDefault: false,
    });
    expect(response.status).toBe(400);
    expect((await list())[1].name).toBe('Work');
  });

  it('reads login states again once they are old (a login from a terminal)', async () => {
    const service = app.app.get(AccountsService);
    await waitFor(async () => (await list())[0].loggedIn === false);
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    // Fresh: not read again.
    service.refreshIfStale(Date.now());
    expect((await list())[0].loggedIn).toBe(false);
    service.refreshIfStale(Date.now() + LOGIN_STALE_MS);
    await waitFor(async () => (await list())[0].loggedIn === true);
  });

  it('keeps an account a review or probe uses until it is done', async () => {
    const account = await addAccount('Work', 'work@example.test');
    const service = app.app.get(AccountsService);
    const state: { finish: (() => void) | null } = { finish: null };
    const using = service.withAccount(account.id, (used) => {
      expect(used.configDir).toBe(join(mainDir, 'crm-accounts', account.id));
      return new Promise<void>((resolve) => {
        state.finish = resolve;
      });
    });
    await waitFor(() => state.finish !== null);
    expect((await call('DELETE', `/api/accounts/${account.id}`)).status).toBe(
      409,
    );
    state.finish?.();
    await using;
    expect((await call('DELETE', `/api/accounts/${account.id}`)).status).toBe(
      204,
    );
    // Gone: probes for it fail instead of using another account.
    await expect(
      service.withAccount(account.id, async () => 'x', { exact: true }),
    ).rejects.toThrow();
  });

  it('continues with the account the session was switched to during the turn the limit ended', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const account = await addAccount('Work', 'work@example.test');
    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        accountId: 'main',
      })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    // Switched while the turn runs; then the old account's limit ends it.
    await call('PATCH', `/api/sessions/${session.id}`, {
      accountId: account.id,
    });
    app.runner.probeUsage = () =>
      ({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 10, resets_at: null },
          seven_day: null,
          seven_day_opus: null,
          seven_day_sonnet: null,
          seven_day_oauth_apps: null,
        },
      }) as never;
    app.runner.last.emit(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          resetsAt: Math.floor((Date.now() + 5 * 3_600_000) / 1000),
          rateLimitType: 'five_hour',
        },
      },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        error: 'rate_limit',
        message: {
          id: 'limit',
          content: [{ type: 'text', text: "You've hit your 5-hour limit" }],
        },
      },
      resultMessage(1, 0, {
        is_error: true,
        result: "You've hit your 5-hour limit",
      }),
    );
    await waitFor(() => app.runner.runs.length === 2);
    expect(app.runner.last.options.account).toEqual({
      configDir: join(mainDir, 'crm-accounts', account.id),
      main: false,
    });
  });

  it('keeps the account when the rest of a session change is refused', async () => {
    const account = await addAccount('Work', 'work@example.test');
    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        accountId: 'main',
      })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    app.runner.last.failSwitch = new Error('model not available');
    const response = await call('PATCH', `/api/sessions/${session.id}`, {
      accountId: account.id,
      model: 'opus',
    });
    expect(response.status).toBe(409);
    expect(
      (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>()
        .accountId,
    ).toBe('main');
  });

  it('takes over limit waits from before accounts without dropping their window', async () => {
    const session = (
      await call('POST', '/api/sessions', { prompt: 'Hi', scratch: true })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    const repository = app.app.get(SessionRepository);
    const wait = {
      since: new Date().toISOString(),
      window: 'model:Fable',
      resumeAt: new Date(Date.now() + 86_400_000).toISOString(),
      resetKnown: true,
      autofixPullRequests: [],
    };
    repository.update(session.id, { status: 'waiting', limitWait: wait });
    // Any change of the accounts makes waiting sessions look at theirs.
    await call('PATCH', '/api/accounts/main', { name: 'Main' });
    expect(repository.require(session.id).limitWait).toEqual({
      ...wait,
      accountId: 'main',
    });
  });

  it('does not restart the process when the session switches away and back during a turn', async () => {
    const account = await addAccount('Work', 'work@example.test');
    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        accountId: 'main',
      })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    await call('PATCH', `/api/sessions/${session.id}`, {
      accountId: account.id,
    });
    await call('PATCH', `/api/sessions/${session.id}`, { accountId: 'main' });
    app.runner.last.emit(resultMessage(1, 0));
    const get = async () =>
      (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>();
    await waitFor(async () => (await get()).status === 'waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.runner.last.closed).toBe(false);
    expect(app.runner.runs).toHaveLength(1);
  });

  it('reports a login Claude Code confirmed as done even when its status cannot be read', async () => {
    const created = (
      await call('POST', '/api/accounts', { name: 'Work' })
    ).json<AccountDto>();
    app.claudeCli.statusError = new Error('timed out');
    app.claudeCli.logins[0].finish();
    await waitFor(
      async () =>
        (await list()).find((a) => a.id === created.id)?.login?.status ===
        'done',
    );
  });

  it('does not restart the process after switching through several accounts back to its own', async () => {
    const work = await addAccount('Work', 'work@example.test');
    const other = await addAccount('Other', 'other@example.test');
    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        accountId: 'main',
      })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    for (const accountId of [work.id, other.id, 'main']) {
      await call('PATCH', `/api/sessions/${session.id}`, { accountId });
    }
    app.runner.last.emit(resultMessage(1, 0));
    await waitFor(
      async () =>
        (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>()
          .status === 'waiting',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.runner.last.closed).toBe(false);
    expect(app.runner.runs).toHaveLength(1);
  });

  it('restarts the process of a session that follows the default when the default changes', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const work = await addAccount('Work', 'work@example.test');
    const session = (
      await call('POST', '/api/sessions', { prompt: 'Hi', scratch: true })
    ).json<SessionDto>();
    await waitFor(() => app.runner.runs.length === 1);
    // An old session: it follows the default account.
    app.app.get(SessionRepository).update(session.id, { accountId: null });
    app.runner.last.emit(resultMessage(1, 0));
    await waitFor(
      async () =>
        (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>()
          .status === 'waiting',
    );
    await call('PATCH', `/api/accounts/${work.id}`, { isDefault: true });
    await waitFor(() => app.runner.last.closed);
    await call('POST', `/api/sessions/${session.id}/messages`, {
      text: 'Go on',
    });
    await waitFor(() => app.runner.runs.length === 2);
    expect(app.runner.last.options.account).toEqual({
      configDir: join(mainDir, 'crm-accounts', work.id),
      main: false,
    });
  });

  describe('automatic switch at the limit', () => {
    /** `type` `null`: a limit Claude Code reported without its window. */
    const hitLimit = (resetsAtMs: number, type: string | null = 'five_hour') =>
      app.runner.last.emit(
        ...(type === null
          ? []
          : [
              {
                type: 'rate_limit_event',
                rate_limit_info: {
                  status: 'rejected',
                  resetsAt: Math.floor(resetsAtMs / 1000),
                  rateLimitType: type,
                },
              },
            ]),
        {
          type: 'assistant',
          parent_tool_use_id: null,
          error: 'rate_limit',
          message: {
            id: 'limit',
            content: [{ type: 'text', text: "You've hit your 5-hour limit" }],
          },
        },
        resultMessage(1, 0, {
          is_error: true,
          result: "You've hit your 5-hour limit",
        }),
      );
    const usage = (percent: number, resetsAt: string | null) =>
      ({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: percent, resets_at: resetsAt },
          seven_day: null,
          seven_day_opus: null,
          seven_day_sonnet: null,
          seven_day_oauth_apps: null,
        },
      }) as never;
    const events = async (sessionId: string) => {
      const sessions = app.app.get(SessionsService);
      return (await sessions.subscribe(sessionId)).events;
    };

    it('continues the turn with the next account that has room', async () => {
      app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
      await call('POST', '/api/accounts/main/refresh');
      const work = await addAccount('Work', 'work@example.test');
      const session = (
        await call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          accountId: 'main',
        })
      ).json<SessionDto>();
      await waitFor(() => app.runner.runs.length === 1);
      app.runner.probeUsage = () => usage(10, null);
      hitLimit(Date.now() + 5 * 3_600_000);

      await waitFor(() => app.runner.runs.length === 2);
      expect(app.runner.last.options.account).toEqual({
        configDir: join(mainDir, 'crm-accounts', work.id),
        main: false,
      });
      expect(app.runner.last.sent[0].text).toBe(LIMIT_SWITCH_CONTINUE_TEXT);
      const after = (
        await call('GET', `/api/sessions/${session.id}`)
      ).json<SessionDto>();
      expect(after.accountId).toBe(work.id);
      expect(await events(session.id)).toContainEqual(
        expect.objectContaining({
          type: 'notice',
          text: limitSwitchNotice('Claude', 'Work'),
        }),
      );
    });

    it('waits for the account that resets first when every account is exhausted', async () => {
      app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
      await call('POST', '/api/accounts/main/refresh');
      const work = await addAccount('Work', 'work@example.test');
      const soon = Date.now() + 3_600_000;
      app.app
        .get(LimitsService)
        .account(work.id)
        .updateFromRateLimit(
          claudeRateLimit({
            status: 'rejected',
            rateLimitType: 'five_hour',
            resetsAt: Math.floor(soon / 1000),
          }),
        );
      const session = (
        await call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          accountId: 'main',
        })
      ).json<SessionDto>();
      await waitFor(() => app.runner.runs.length === 1);
      app.runner.probeUsage = () => usage(100, new Date(soon).toISOString());
      hitLimit(Date.now() + 5 * 3_600_000);

      const get = async () =>
        (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>();
      await waitFor(async () => {
        const dto = await get();
        return (
          dto.accountId === work.id &&
          dto.waitingFor === 'limit' &&
          dto.limitResetKnown === true
        );
      });
      const resumes = Date.parse((await get()).limitResumesAt ?? '');
      expect(resumes).toBeGreaterThan(soon - 1000);
      expect(resumes).toBeLessThan(soon + 5 * 60_000);
      expect(app.runner.runs).toHaveLength(1);
    });

    const mainLoggedIn = async () => {
      app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
      await call('POST', '/api/accounts/main/refresh');
    };
    const startOn = async (accountId: string) => {
      const session = (
        await call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          accountId,
        })
      ).json<SessionDto>();
      await waitFor(() => app.runner.runs.length >= 1);
      return session;
    };
    const get = async (id: string) =>
      (await call('GET', `/api/sessions/${id}`)).json<SessionDto>();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

    it('does not switch to an account exhausted on the same per-model window', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const later = Date.now() + 3 * 86_400_000;
      app.app
        .get(LimitsService)
        .account(work.id)
        .updateFromRateLimit(
          claudeRateLimit({
            status: 'rejected',
            rateLimitType: 'seven_day_opus',
            resetsAt: Math.floor(later / 1000),
          }),
        );
      const session = await startOn('main');
      hitLimit(Date.now() + 86_400_000, 'seven_day_opus');
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
      expect(app.runner.runs).toHaveLength(1);
    });

    it('tries each account once until a turn gets through', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      // Limits without their window: nothing marks an account exhausted.
      hitLimit(Date.now(), null);
      await waitFor(() => app.runner.runs.length === 2);
      expect((await get(session.id)).accountId).toBe(work.id);
      hitLimit(Date.now(), null);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      await settle();
      expect(app.runner.runs).toHaveLength(2);
      expect((await get(session.id)).accountId).toBe(work.id);
    });

    it('keeps the account the user chose during the turn', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const other = await addAccount('Other', 'other@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      await call('PATCH', `/api/sessions/${session.id}`, {
        accountId: other.id,
      });
      hitLimit(Date.now() + 3_600_000);
      await waitFor(() => app.runner.runs.length === 2);
      expect((await get(session.id)).accountId).toBe(other.id);
      expect(app.runner.last.options.account?.configDir).toBe(
        join(mainDir, 'crm-accounts', other.id),
      );
      expect(work.id).not.toBe(other.id);
    });

    it('goes ahead with the new account when its limits cannot be read', async () => {
      await mainLoggedIn();
      await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => {
        throw new Error('usage not available');
      };
      await startOn('main');
      hitLimit(Date.now() + 3_600_000);
      await waitFor(() => app.runner.runs.length === 2);
    });

    it('goes back to the original account when it resets before the one switched to', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const soon = Date.now() + 30 * 60_000;
      // Work's limits are unknown until read: then its week is used up.
      app.runner.probeUsage = () =>
        ({
          subscription_type: 'max',
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: {
              utilization: 100,
              resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString(),
            },
            seven_day_opus: null,
            seven_day_sonnet: null,
            seven_day_oauth_apps: null,
          },
        }) as never;
      const session = await startOn('main');
      hitLimit(soon);
      await waitFor(async () => {
        const dto = await get(session.id);
        return dto.accountId === 'main' && dto.limitResetKnown === true;
      });
      const resumes = Date.parse((await get(session.id)).limitResumesAt ?? '');
      expect(resumes).toBeLessThan(soon + 5 * 60_000);
      expect(app.runner.runs).toHaveLength(1);
      expect(work.id).toBeTruthy();
    });

    it('does not park the session on an account exhausted for days when its own reset is unknown', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.app
        .get(LimitsService)
        .account(work.id)
        .updateFromRateLimit(
          claudeRateLimit({
            status: 'rejected',
            rateLimitType: 'seven_day',
            resetsAt: Math.floor((Date.now() + 3 * 86_400_000) / 1000),
          }),
        );
      const session = await startOn('main');
      hitLimit(Date.now(), null);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
    });

    it('does not switch while background tasks keep the process', async () => {
      await mainLoggedIn();
      await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      app.runner.last.emit({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'x' }],
      });
      hitLimit(Date.now() + 3_600_000);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
      expect(app.runner.runs).toHaveLength(1);
    });

    it('replaces a process kept on the previous account when the user continues now', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      app.runner.last.emit({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'x' }],
      });
      hitLimit(Date.now() + 3_600_000);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      // The user switches: the background task keeps the old process.
      await call('PATCH', `/api/sessions/${session.id}`, {
        accountId: work.id,
      });
      await settle();
      expect(app.runner.runs).toHaveLength(1);
      expect(app.runner.last.closed).toBe(false);

      const resumed = await call(
        'POST',
        `/api/sessions/${session.id}/limit-wait/resume`,
      );
      expect(resumed.status).toBeLessThan(300);
      await waitFor(() => app.runner.runs.length === 2);
      expect(app.runner.runs[0].closed).toBe(true);
      expect(app.runner.last.options.account?.configDir).toBe(
        join(mainDir, 'crm-accounts', work.id),
      );
      expect(await events(session.id)).toContainEqual(
        expect.objectContaining({
          type: 'notice',
          text: BACKGROUND_TASKS_ENDED,
        }),
      );
      // One continuation, on the new account only.
      await settle();
      expect(app.runner.runs).toHaveLength(2);
      expect(app.runner.last.sent.map((message) => message.text)).toEqual([
        LIMIT_SWITCH_CONTINUE_TEXT,
      ]);
      expect((await get(session.id)).waitingFor).not.toBe('limit');
    });

    it('ends the previews of a process kept for them when the user continues now', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      // A preview of a dev server keeps the process.
      const previews = app.app.get(PreviewsService);
      let active = true;
      jest
        .spyOn(previews, 'forSession')
        .mockImplementation(() => (active ? [{} as PreviewDto] : []));
      const stopSession = jest
        .spyOn(previews, 'stopSession')
        .mockImplementation(async () => {
          active = false;
        });
      hitLimit(Date.now() + 3_600_000);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      await call('PATCH', `/api/sessions/${session.id}`, {
        accountId: work.id,
      });
      await settle();
      expect(app.runner.runs).toHaveLength(1);
      expect(app.runner.last.closed).toBe(false);

      const resumed = await call(
        'POST',
        `/api/sessions/${session.id}/limit-wait/resume`,
      );
      expect(resumed.status).toBeLessThan(300);
      await waitFor(() => app.runner.runs.length === 2);
      expect(stopSession).toHaveBeenCalledWith(session.id);
      expect(app.runner.runs[0].closed).toBe(true);
      expect(app.runner.last.options.account?.configDir).toBe(
        join(mainDir, 'crm-accounts', work.id),
      );
      expect(await events(session.id)).toContainEqual(
        expect.objectContaining({
          type: 'notice',
          text: ACCOUNT_PROCESS_PREVIEWS_ENDED,
        }),
      );
    });

    it('does not close the kept process during a turn Claude Code began itself', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      app.runner.last.emit({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'x' }],
      });
      hitLimit(Date.now() + 3_600_000);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      await call('PATCH', `/api/sessions/${session.id}`, {
        accountId: work.id,
      });
      // The task ends and Claude Code begins a turn by itself.
      app.runner.last.emit(
        { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
        {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'message_start', message: { id: 'own' } },
        },
      );
      await waitFor(async () => (await get(session.id)).status === 'running');

      const resumed = await call(
        'POST',
        `/api/sessions/${session.id}/limit-wait/resume`,
      );
      expect(resumed.status).toBe(409);
      expect(app.runner.last.closed).toBe(false);
      expect((await get(session.id)).status).toBe('running');
      expect(app.runner.runs).toHaveLength(1);
    });

    it('replaces a process kept on the previous account when the user sends a held message now', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const session = await startOn('main');
      app.runner.last.emit({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'x' }],
      });
      hitLimit(Date.now() + 3_600_000);
      await waitFor(async () => (await get(session.id)).waitingFor === 'limit');
      const [first, second] = [randomUUID(), randomUUID()];
      for (const [id, text] of [
        [first, 'held-1'],
        [second, 'held-2'],
      ]) {
        await call('POST', `/api/sessions/${session.id}/messages`, {
          id,
          text,
        });
      }
      await call('PATCH', `/api/sessions/${session.id}`, {
        accountId: work.id,
      });
      await settle();
      expect(app.runner.runs).toHaveLength(1);

      const sent = await call(
        'POST',
        `/api/sessions/${session.id}/queued-messages/${second}/send`,
      );
      expect(sent.status).toBeLessThan(300);
      await waitFor(() => app.runner.runs.length === 2);
      await settle();
      expect(app.runner.runs[0].closed).toBe(true);
      expect(app.runner.last.options.account?.configDir).toBe(
        join(mainDir, 'crm-accounts', work.id),
      );
      // Only the message the user picked; the other one waits its turn.
      expect(app.runner.last.sent.map((message) => message.text)).toEqual([
        'held-2',
      ]);
      expect(app.runner.runs).toHaveLength(2);
    });

    it('backs off after continuations on every account failed', async () => {
      await mainLoggedIn();
      await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => usage(10, null);
      const sessions = app.app.get(SessionsService);
      sessions.limitUnknownRecheckMs = 50;
      sessions.limitRetryRecheckMs = 600_000;
      const session = await startOn('main');
      const sent = () =>
        app.runner.runs.reduce((count, run) => count + run.sent.length, 0);
      // Limits without their window: the app cannot see them coming.
      const fail = async (before: number) => {
        await waitFor(() => sent() > before);
        hitLimit(Date.now(), null);
      };
      hitLimit(Date.now(), null); // main: switch to Work
      await fail(1); // Work: both tried, wait 50 ms, retry on Work
      await fail(2); // Work again: switch to main (no retry reset)
      await fail(3); // main: both tried, a retry failed before
      await waitFor(async () => {
        const dto = await get(session.id);
        return (
          dto.waitingFor === 'limit' &&
          Date.parse(dto.limitResumesAt ?? '') > Date.now() + 60_000
        );
      });
    });

    it('stays with the only account', async () => {
      const session = (
        await call('POST', '/api/sessions', { prompt: 'Hi', scratch: true })
      ).json<SessionDto>();
      await waitFor(() => app.runner.runs.length === 1);
      hitLimit(Date.now() + 3_600_000);
      const get = async () =>
        (await call('GET', `/api/sessions/${session.id}`)).json<SessionDto>();
      await waitFor(async () => (await get()).waitingFor === 'limit');
      expect((await get()).accountId).toBe('main');
    });
  });

  it('chooses accounts per provider', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const work = await addAccount('Work', 'work@example.test');
    const db = app.app.get<AppDatabase>(DATABASE);
    // An account of another provider (only Claude exists so far).
    db.insert(accounts)
      .values({
        id: 'other-1',
        provider: 'chatgpt' as never,
        name: 'Other',
        position: 5,
        directory: null,
        isDefault: true,
        loggedIn: true,
      })
      .run();
    const service = app.app.get(AccountsService);
    // Each provider has its own default.
    expect(service.effectiveId(null, 'claude')).toBe('main');
    expect(service.effectiveId(null, 'chatgpt' as never)).toBe('other-1');
    // An account of another provider does not count for a session.
    expect(service.effectiveId('other-1', 'claude')).toBe('main');
    expect(() => service.forNewSession('other-1', 'claude')).toThrow(/engine/);
    // Making a Claude account the default leaves the other provider's.
    await call('PATCH', `/api/accounts/${work.id}`, { isDefault: true });
    expect(service.effectiveId(null, 'claude')).toBe(work.id);
    expect(service.effectiveId(null, 'chatgpt' as never)).toBe('other-1');
    // The automatic switch stays within the provider.
    expect(service.nextAvailable(work.id)).toBe('main');
    // A provider without accounts: nothing to pick, starting says so.
    db.delete(accounts).where(eq(accounts.id, 'other-1')).run();
    expect(service.effectiveId(null, 'chatgpt' as never)).toBeNull();
    expect(() => service.forNewSession(undefined, 'chatgpt' as never)).toThrow(
      /Settings/,
    );
  });

  describe('automatic switch before the limit', () => {
    const mainLoggedIn = async () => {
      app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
      await call('POST', '/api/accounts/main/refresh');
    };
    /** Marks an account's 5-hour window as used to `percent`. */
    const used = (accountId: string, percent: number) =>
      app.app
        .get(LimitsService)
        .account(accountId)
        .updateFromRateLimit(
          claudeRateLimit({
            status: percent >= 100 ? 'rejected' : 'allowed_warning',
            rateLimitType: 'five_hour',
            utilization: percent / 100,
            resetsAt: Math.floor((Date.now() + 3_600_000) / 1000),
          }),
        );
    const startOn = async (accountId: string) => {
      const session = (
        await call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          accountId,
        })
      ).json<SessionDto>();
      await waitFor(() => app.runner.runs.length >= 1);
      return session;
    };
    const get = async (id: string) =>
      (await call('GET', `/api/sessions/${id}`)).json<SessionDto>();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
    const events = async (sessionId: string) =>
      (await app.app.get(SessionsService).subscribe(sessionId)).events;

    it('has a threshold of 95 % by default that can be changed', async () => {
      expect(
        (await call('GET', '/api/accounts/switching')).json<unknown>(),
      ).toEqual({ threshold: 95 });
      const changed = await call('PATCH', '/api/accounts/switching', {
        threshold: 90,
      });
      expect(changed.json<unknown>()).toEqual({ threshold: 90 });
      expect(
        (await call('GET', '/api/accounts/switching')).json<unknown>(),
      ).toEqual({ threshold: 90 });
      for (const threshold of [49, 101, 92.5, '95']) {
        expect(
          (await call('PATCH', '/api/accounts/switching', { threshold }))
            .status,
        ).toBe(400);
      }
    });

    it('switches between turns once the account reaches the threshold', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      used(work.id, 40);
      const session = await startOn('main');
      used('main', 96);
      app.runner.last.emit(resultMessage(1, 0));

      await waitFor(async () => (await get(session.id)).accountId === work.id);
      expect((await get(session.id)).status).toBe('waiting');
      expect(await events(session.id)).toContainEqual(
        expect.objectContaining({
          type: 'notice',
          text: limitThresholdNotice('Claude', 'Work', 95),
        }),
      );
      // No continuation of its own: the next message goes to Work.
      await settle();
      expect(app.runner.runs).toHaveLength(1);
      await call('POST', `/api/sessions/${session.id}/messages`, {
        text: 'Next',
      });
      await waitFor(() => app.runner.runs.length === 2);
      expect(app.runner.last.options.account?.configDir).toBe(
        join(mainDir, 'crm-accounts', work.id),
      );
    });

    it('stays below the threshold, when every other account is at it, and when it is off', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const session = await startOn('main');
      used('main', 94);
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');

      used('main', 97);
      used(work.id, 98);
      await call('POST', `/api/sessions/${session.id}/messages`, {
        text: 'Next',
      });
      await waitFor(async () => (await get(session.id)).status === 'running');
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');

      used(work.id, 10);
      await call('PATCH', '/api/accounts/switching', { threshold: 100 });
      await call('POST', `/api/sessions/${session.id}/messages`, {
        text: 'Again',
      });
      await waitFor(async () => (await get(session.id)).status === 'running');
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
    });

    it('does not switch to an account whose per-model week is used up', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.app
        .get(LimitsService)
        .account(work.id)
        .updateFromRateLimit(
          claudeRateLimit({
            status: 'rejected',
            rateLimitType: 'seven_day_opus',
            resetsAt: Math.floor((Date.now() + 86_400_000) / 1000),
          }),
        );
      const session = await startOn('main');
      used('main', 96);
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
    });

    it('keeps an account the user chose at the threshold', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const session = await startOn(work.id);
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      used('main', 96);
      await call('PATCH', `/api/sessions/${session.id}`, {
        accountId: 'main',
      });
      await call('POST', `/api/sessions/${session.id}/messages`, {
        text: 'Next',
      });
      await waitFor(() => app.runner.runs.length === 2);
      expect(app.runner.last.options.account?.main).toBe(true);
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
    });

    it('does not count a per-model week of the session’s own account', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.app
        .get(LimitsService)
        .account('main')
        .updateFromRateLimit(
          claudeRateLimit({
            status: 'rejected',
            rateLimitType: 'seven_day_sonnet',
            resetsAt: Math.floor((Date.now() + 86_400_000) / 1000),
          }),
        );
      // The default for new sessions ...
      expect(app.app.get(AccountsService).forNewSession(undefined)).toBe(
        'main',
      );
      // Not blocked for new sessions ...
      expect((await list()).map((a) => a.blockedForNewSessions)).toEqual([
        false,
        false,
      ]);
      // ... and not switched away from at a turn's end.
      const session = await startOn('main');
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe('main');
      expect(work.id).toBeTruthy();
    });

    it('does not go back to an account whose limit stopped a turn', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      app.runner.probeUsage = () => {
        throw new Error('usage not available');
      };
      const session = await startOn('main');
      // A limit the app cannot see (no window): on to Work.
      app.runner.last.emit(
        {
          type: 'assistant',
          parent_tool_use_id: null,
          error: 'rate_limit',
          message: {
            id: 'limit',
            content: [{ type: 'text', text: "You've hit your limit" }],
          },
        },
        resultMessage(1, 0, {
          is_error: true,
          result: "You've hit your limit",
        }),
      );
      await waitFor(() => app.runner.runs.length === 2);
      expect((await get(session.id)).accountId).toBe(work.id);
      // Work near its limit, and the turn did not get through: main stays
      // excluded.
      used(work.id, 96);
      app.runner.last.emit(
        resultMessage(1, 0, { is_error: true, result: 'Something failed' }),
      );
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      expect((await get(session.id)).accountId).toBe(work.id);
    });

    it('keeps the account while Claude goes on by itself', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const session = await startOn('main');
      used('main', 96);
      const tool = app.runner.last.options.tools?.find(
        (entry) => entry.name === 'set_waiting_state',
      );
      if (!tool) {
        throw new Error('set_waiting_state is missing');
      }
      await tool.handler(
        { waiting_on: 'work', reason: 'CI of PR #1' },
        { toolUseId: 'toolu_wait' },
      );
      app.runner.last.emit(resultMessage(1, 0));
      await waitFor(async () => (await get(session.id)).status === 'waiting');
      await settle();
      // The process stays for the wake: switching would only be announced.
      expect((await get(session.id)).accountId).toBe('main');
      expect(work.id).toBeTruthy();
    });

    it('refuses new sessions on an account at the threshold while another is below', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      used('main', 96);
      const create = (accountId: string) =>
        call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          accountId,
        });
      const blocked = await create('main');
      expect(blocked.status).toBe(409);
      expect(blocked.json<{ message: string }>().message).toMatch(/95 %/);
      const accountsNow = await list();
      expect(accountsNow.map((a) => [a.id, a.blockedForNewSessions])).toEqual([
        ['main', true],
        [work.id, false],
      ]);
      expect((await create(work.id)).status).toBe(201);
      // Every account at it: the choice goes through.
      used(work.id, 97);
      expect((await list()).every((a) => !a.blockedForNewSessions)).toBe(true);
      expect((await create('main')).status).toBe(201);
      // Both started before the app closes.
      await waitFor(() => app.runner.runs.length === 2);
    });

    it('starts new sessions on an account below the threshold', async () => {
      await mainLoggedIn();
      const work = await addAccount('Work', 'work@example.test');
      const service = app.app.get(AccountsService);
      used('main', 96);
      expect(service.forNewSession(undefined)).toBe(work.id);
      // Every account at the threshold: the first one not exhausted.
      used(work.id, 97);
      expect(service.forNewSession(undefined)).toBe('main');
      used('main', 100);
      expect(service.forNewSession(undefined)).toBe(work.id);
    });
  });

  it("prefers an environment's account for new sessions, unless its limit is exhausted", async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const work = await addAccount('Work', 'work@example.test');
    const environment = (
      await call('POST', '/api/environments', {
        name: 'Work',
        presets: { 'claude-code': { accountId: work.id } },
      })
    ).json<{ id: string }>();
    const create = async (body: Record<string, unknown> = {}) =>
      (
        await call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          environmentId: environment.id,
          ...body,
        })
      ).json<SessionDto>();

    expect((await create()).accountId).toBe(work.id);
    // A choice of the user wins.
    expect((await create({ accountId: 'main' })).accountId).toBe('main');

    // Exhausted: passed over like the default.
    app.app
      .get(LimitsService)
      .account(work.id)
      .updateFromRateLimit(
        claudeRateLimit({
          status: 'rejected',
          rateLimitType: 'five_hour',
          resetsAt: Math.floor((Date.now() + 3_600_000) / 1000),
        }),
      );
    expect((await create()).accountId).toBe('main');
  });

  it('passes a logged-out environment account over and drops a removed one', async () => {
    app.claudeCli.statuses.set(mainDir, loggedIn('main@example.test'));
    await call('POST', '/api/accounts/main/refresh');
    const work = await addAccount('Work', 'work@example.test');
    await call('POST', '/api/environments', {
      name: 'Work',
      presets: { 'claude-code': { accountId: work.id } },
    });
    const environment = (
      await call('GET', '/api/environments')
    ).json<EnvironmentListResponse>().environments[0];
    app.app
      .get<AppDatabase>(DATABASE)
      .update(accounts)
      .set({ loggedIn: false })
      .where(eq(accounts.id, work.id))
      .run();
    const session = (
      await call('POST', '/api/sessions', {
        prompt: 'Hi',
        scratch: true,
        environmentId: environment.id,
      })
    ).json<SessionDto>();
    expect(session.accountId).toBe('main');
    // Also when the default is exhausted: wait for it, not for the
    // logged-out preset.
    app.app
      .get(LimitsService)
      .account('main')
      .updateFromRateLimit(
        claudeRateLimit({
          status: 'rejected',
          rateLimitType: 'five_hour',
          resetsAt: Math.floor((Date.now() + 3_600_000) / 1000),
        }),
      );
    expect(
      (
        await call('POST', '/api/sessions', {
          prompt: 'Hi',
          scratch: true,
          environmentId: environment.id,
        })
      ).json<SessionDto>().accountId,
    ).toBe('main');

    // Removing it clears the preset.
    expect((await call('DELETE', `/api/accounts/${work.id}`)).status).toBe(204);
    const after = (
      await call('GET', '/api/environments')
    ).json<EnvironmentListResponse>().environments[0];
    expect(after.presets['claude-code'].accountId).toBeNull();
  });

  it('reads the models again for another default account', async () => {
    const work = await addAccount('Work', 'work@example.test');
    await call('GET', '/api/models');
    await call('GET', '/api/models');
    const probes = app.runner.probes;
    await call('PATCH', `/api/accounts/${work.id}`, { isDefault: true });
    await call('GET', '/api/models');
    expect(app.runner.probes).toBe(probes + 1);
  });
});
