import { WebSocket } from 'ws';
import { SESSIONS_WS_PATH } from '../sessions/sessions.gateway';
import {
  postJson,
  rawRequest,
  startTestApp,
  type TestApp,
} from '../testing/test-app';
import { Authenticator } from './authenticator';
import { FakeAccess } from './testing/fake-access';

const API_UID = process.getuid?.() ?? -1;
/** Socket inode of connections that a process the API started holds. */
const SESSION_INODE = 1;
const SESSION_PEER = { uid: API_UID, inode: SESSION_INODE };

describe('authentication', () => {
  let app: TestApp;
  let access: FakeAccess;
  /** Owner of the peer of loopback connections, as the kernel reports. */
  let peer: { uid: number; inode: number } | null;

  beforeEach(async () => {
    access = new FakeAccess();
    peer = null;
    const auth = { mode: 'cloudflare-access' as const, access: access.config };
    app = await startTestApp(
      { auth },
      {
        configure: (builder) =>
          builder
            .overrideProvider(Authenticator)
            .useValue(
              new Authenticator(
                auth,
                access.verifier(),
                () => peer,
                (inode) => inode === SESSION_INODE,
              ),
            ),
      },
    );
  });
  afterEach(() => app.close());

  const get = (path: string, headers: Record<string, string> = {}) =>
    rawRequest(app.port, 'GET', path, headers);

  it('requires a valid Access token and says why it refuses', async () => {
    const missing = await get('/api/sessions');
    expect(missing.status).toBe(401);
    expect(missing.headers['www-authenticate']).toBe('CloudflareAccess');
    expect(missing.json()).toEqual({
      statusCode: 401,
      reason: 'access_token_missing',
      message: 'Sign in through Cloudflare Access',
    });
    const now = Math.floor(Date.now() / 1000);
    const expired = await get('/api/sessions', {
      'cf-access-jwt-assertion': access.token({ exp: now - 3600 }),
    });
    expect(expired.json<{ reason: string }>().reason).toBe(
      'access_token_expired',
    );
    const foreign = await get('/api/sessions', {
      'cf-access-jwt-assertion': access.token({ aud: ['other-app'] }),
    });
    expect(foreign.status).toBe(401);

    expect(
      (
        await get('/api/sessions', {
          'cf-access-jwt-assertion': access.token(),
        })
      ).status,
    ).toBe(200);
    // The cookie is the fallback.
    expect(
      (
        await get('/api/sessions', {
          cookie: `a=b; CF_Authorization=${access.token()}`,
        })
      ).status,
    ).toBe(200);
    // Static files and unknown paths too.
    expect((await get('/index.html')).status).toBe(401);
  });

  it('refuses identities outside the allowlist with 403', async () => {
    access.config.allowedEmails = ['grace@example.com'];
    const response = await get('/api/sessions', {
      'cf-access-jwt-assertion': access.token(),
    });
    expect(response.status).toBe(403);
    expect(response.json<{ reason: string }>().reason).toBe(
      'access_email_not_allowed',
    );
  });

  it('exempts the health check only', async () => {
    expect((await get('/api/health')).status).toBe(200);
    // The credential endpoint of earlier versions is gone, not exempt.
    expect(
      (
        await postJson(app.port, '/api/git/credentials', {
          protocol: 'https',
          host: 'github.com',
          path: 'a/b',
        })
      ).status,
    ).toBe(401);
    expect((await postJson(app.port, '/api/git/other', {})).status).toBe(401);
    expect((await rawRequest(app.port, 'POST', '/api/health')).status).toBe(
      401,
    );
    // The new routes are not exempt either.
    expect(
      (await postJson(app.port, '/api/sessions/x/permission-requests/y', {}))
        .status,
    ).toBe(401);
    expect((await get('/api/models')).status).toBe(401);
    expect((await get('/api/sessions/x/diff')).status).toBe(401);
    expect(
      (await postJson(app.port, '/api/sessions/x/autofix/stop', {})).status,
    ).toBe(401);
    // The webhook needs no Access token: its signature is checked instead
    // (no secret configured here, so it refuses everything).
    const webhook = await postJson(app.port, '/api/github/webhook', {});
    expect(webhook.status).toBe(503);
    expect((await get('/api/github/webhook')).status).toBe(401);
  });

  it('refuses session processes, whatever token they bring', async () => {
    peer = SESSION_PEER;
    const response = await get('/api/sessions', {
      'cf-access-jwt-assertion': access.token(),
    });
    expect(response.status).toBe(403);
    expect(response.json<{ reason: string }>().reason).toBe(
      'session_process_refused',
    );
    const push = await postJson(
      app.port,
      '/api/sessions/x/repositories/y/push',
      {},
      { 'cf-access-jwt-assertion': access.token() },
    );
    expect(push.status).toBe(403);
    // A session process can never answer its own approval requests, change
    // its mode or model, or look at what waits for approval.
    const token = { 'cf-access-jwt-assertion': access.token() };
    for (const [method, path] of [
      ['POST', '/api/sessions/x/permission-requests/y'],
      ['GET', '/api/sessions/x/permission-requests'],
      ['PATCH', '/api/sessions/x'],
      ['DELETE', '/api/sessions/x/queued-messages/y'],
      ['GET', '/api/models'],
      ['GET', '/api/limits'],
      // Files Claude showed.
      ['GET', '/api/shown-files/x'],
      ['GET', '/api/shown-files/x/content'],
      ['GET', '/api/shown-files/x/live'],
      // Images for messages.
      ['POST', '/api/attachments'],
      ['GET', '/api/attachments/x'],
      // Files of the session for @ references.
      ['GET', '/api/sessions/x/files?query=a'],
      // GitHub references: suggestions, previews, what Claude got.
      ['GET', '/api/github/references?query=1&repositories=a/b'],
      ['GET', '/api/github/references/a/b/1'],
      ['GET', '/api/sessions/x/messages/y/context'],
      // What the session changed.
      ['GET', '/api/sessions/x/diff'],
      ['GET', '/api/sessions/x/diff/file?repositoryId=r&path=a'],
      // Notifications: settings, devices, tests and approval buttons.
      ['GET', '/api/notifications'],
      ['PUT', '/api/notifications/preferences'],
      ['POST', '/api/notifications/push-subscriptions'],
      ['POST', '/api/notifications/push-subscriptions/remove'],
      ['DELETE', '/api/notifications/push-subscriptions/x'],
      ['POST', '/api/notifications/test'],
      ['POST', '/api/notifications/approval-actions'],
      // PR automation: switches, stopping a run, kept clones, and the
      // webhook (sessions never get its secret; they may not even try).
      ['PATCH', '/api/sessions/x/pull-requests/1/automation'],
      ['POST', '/api/sessions/x/autofix/stop'],
      ['GET', '/api/sessions/x/repositories/y/clone-loss'],
      ['POST', '/api/sessions/x/repositories/y/discard-clone'],
      ['POST', '/api/github/webhook'],
      // Managing sessions: cleanup, archive, delete, search, statistics,
      // leftovers in the workspace.
      ['GET', '/api/sessions?archived=only'],
      ['GET', '/api/sessions/x/cleanup'],
      ['POST', '/api/sessions/x/cleanup'],
      ['POST', '/api/sessions/x/archive'],
      ['POST', '/api/sessions/x/unarchive'],
      ['GET', '/api/sessions/x/deletion'],
      ['POST', '/api/sessions/x/delete'],
      ['GET', '/api/search?q=a'],
      ['GET', '/api/usage?granularity=week'],
      ['GET', '/api/workspace/orphans'],
      ['POST', '/api/workspace/orphans/remove'],
      ['POST', '/api/workspace/missing/forget'],
      // Adding repositories to a running session (Claude asks through its
      // tool, which needs the user's approval).
      ['POST', '/api/sessions/x/repositories'],
      ['POST', '/api/sessions/x/repositories/y/addition/retry'],
      ['POST', '/api/sessions/x/repositories/y/addition/accept'],
      ['POST', '/api/sessions/x/repositories/y/addition/remove'],
    ] as const) {
      const response =
        method === 'GET' || method === 'DELETE'
          ? await rawRequest(app.port, method, path, token)
          : await rawRequest(
              app.port,
              method,
              path,
              { ...token, 'content-type': 'application/json' },
              '{}',
            );
      expect([method, path, response.status]).toEqual([method, path, 403]);
      expect(response.json<{ reason: string }>().reason).toBe(
        'session_process_refused',
      );
    }
    // What sessions need stays reachable.
    expect((await get('/api/health')).status).toBe(200);
    // Other processes of the same user (not started by the API) and other
    // local users are not affected.
    for (const other of [
      { uid: API_UID, inode: SESSION_INODE + 1 },
      { uid: API_UID + 1, inode: SESSION_INODE },
    ]) {
      peer = other;
      expect(
        (
          await get('/api/sessions', {
            'cf-access-jwt-assertion': access.token(),
          })
        ).status,
      ).toBe(200);
    }
  });

  describe('WebSocket upgrades', () => {
    const connect = (headers: Record<string, string>) =>
      new Promise<{ opened: boolean; status?: number }>((resolve) => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${app.port}${SESSIONS_WS_PATH}`,
          {
            headers,
          },
        );
        socket.on('open', () => {
          socket.close();
          resolve({ opened: true });
        });
        socket.on('unexpected-response', (_request, response) =>
          resolve({ opened: false, status: response.statusCode }),
        );
        socket.on('error', () => resolve({ opened: false }));
      });

    it('need a valid token as well', async () => {
      expect(await connect({})).toEqual({ opened: false, status: 401 });
      expect(
        await connect({
          'cf-access-jwt-assertion': access.token({ aud: 'x' }),
        }),
      ).toEqual({ opened: false, status: 401 });
      expect(
        await connect({ 'cf-access-jwt-assertion': access.token() }),
      ).toEqual({
        opened: true,
      });
      expect(
        await connect({ cookie: `CF_Authorization=${access.token()}` }),
      ).toEqual({
        opened: true,
      });
      peer = SESSION_PEER;
      expect(
        await connect({ 'cf-access-jwt-assertion': access.token() }),
      ).toEqual({
        opened: false,
        status: 403,
      });
    });
  });
});
