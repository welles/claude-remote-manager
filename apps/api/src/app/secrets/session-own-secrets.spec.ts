import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentTool } from '../agent/agent-runner';
import { approvalActions } from '../notifications/notification-text';
import {
  HAND_OVER_SECRET_TOOL_NAME,
  REQUEST_SECRET_TOOL_NAME,
} from '../sessions/app-tools';
import { SessionEventRepository } from '../sessions/session-event.repository';
import { flush, waitFor } from '../sessions/testing/fake-agent';
import { MAX_SESSION_SECRETS } from './session-own-secrets';
import { WorkspaceHarness } from '../workspaces/testing/workspace-harness';

describe('secrets of a session', () => {
  let harness: WorkspaceHarness;
  let keys: string;

  beforeEach(async () => {
    harness = new WorkspaceHarness();
    await harness.start();
    keys = join(harness.dir, 'keys');
    await mkdir(keys);
  });
  afterEach(() => harness.close());

  const SECRET = 'sk_live_abcdef123';
  const PEM = `-----BEGIN KEY-----\n${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldY'.repeat(2)}\n-----END KEY-----\n`;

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
      id: session.id,
      cwd: session.cwd,
      options,
      list: tool('list_secrets'),
      read: tool('read_secret'),
      request: tool('request_secret'),
      handOver: tool('hand_over_secret'),
    };
  };
  type Started = Awaited<ReturnType<typeof started>>;

  const ask = (session: Started, name = 'API_TOKEN', toolUseId = 't1') =>
    session.request.handler(
      { name, description: 'Token of the API', reason: 'Deploy' },
      { toolUseId },
    );
  const pendingId = async (id: string) => {
    await flush();
    return harness.approver.pendingRequests(id)[0].requestId;
  };
  /** The user enters a value for `name`. */
  const entered = async (session: Started, value = SECRET, name?: string) => {
    const result = ask(session, name);
    await harness.service.provideSecret(
      session.id,
      await pendingId(session.id),
      { value },
    );
    return result;
  };
  const pathIn = (text: string) =>
    /in the file (\S+)/.exec(text)?.[1] as string;
  const handedOver = async (
    session: Started,
    content: string | Buffer = PEM,
    name = 'SIGNING_KEY',
  ) => {
    const path = join(keys, 'signing.pem');
    await writeFile(path, content);
    return session.handOver.handler(
      { path, name, description: 'Signs releases' },
      { toolUseId: 'h1' },
    );
  };
  const say = async (text: string) => {
    harness.runner.last.emit({
      type: 'assistant',
      message: {
        id: `m-${text.length}`,
        role: 'assistant',
        content: [{ type: 'text', text }],
      },
      parent_tool_use_id: null,
    } as never);
    await flush();
  };
  const everything = (id: string) =>
    JSON.stringify([
      harness.eventsOf(id),
      new SessionEventRepository(harness.db).list(id),
      harness.service.get(id),
    ]);

  /** What the app has of the session now (not what clients got before). */
  const kept = async (id: string) =>
    JSON.stringify([
      (await harness.service.historyEvents(id)).events,
      new SessionEventRepository(harness.db).list(id),
      harness.service.get(id),
    ]);

  describe('request_secret', () => {
    it('gives the entered value as a file and nowhere else', async () => {
      const session = await started();
      expect(session.options.allowedTools).toEqual(
        expect.arrayContaining([
          REQUEST_SECRET_TOOL_NAME,
          HAND_OVER_SECRET_TOOL_NAME,
        ]),
      );
      const result = await entered(session);
      expect(result.isError).toBeUndefined();
      expect(result.text).not.toContain(SECRET);
      expect(readFileSync(pathIn(result.text), 'utf8')).toBe(SECRET);

      const [request] = harness.eventsOfType(session.id, 'permission.request');
      expect(request).toMatchObject({
        toolUseId: 't1',
        sessionAllow: null,
        secretRequest: {
          name: 'API_TOKEN',
          description: 'Token of the API',
          reason: 'Deploy',
          replaces: false,
        },
      });
      // Its value cannot be entered in a notification.
      expect(approvalActions(request)).toEqual(['deny']);
      expect(harness.service.get(session.id).secrets).toMatchObject([
        { name: 'API_TOKEN', origin: 'user', length: SECRET.length },
      ]);
      await say(`The token is ${SECRET}.`);
      expect(everything(session.id)).toContain('The token is ***.');
      expect(everything(session.id)).not.toContain(SECRET);
    });

    it('masks a value that was in the conversation before', async () => {
      const session = await started();
      const stored = new SessionEventRepository(harness.db);
      harness.service.recordEvent(session.id, {
        type: 'notice',
        level: 'info',
        text: `Stored ${SECRET}`,
      });
      harness.sessions.update(session.id, { title: `Use ${SECRET}` });
      await say(`You pasted ${SECRET}`);
      expect(JSON.stringify(stored.list(session.id))).toContain(SECRET);
      const masked: string[] = [];
      harness.service.historyMasked = (_id, mask) =>
        void masked.push(mask(SECRET));

      const before = await harness.service.subscribe(session.id);
      await entered(session);
      expect(await kept(session.id)).not.toContain(SECRET);
      expect(JSON.stringify(stored.list(session.id))).toContain('Stored ***');
      expect(harness.service.get(session.id).title).toBe('Use ***');
      expect(masked).toEqual(['***']);
      // A client that reconnects gets the masked events, not only new ones.
      const after = await harness.service.subscribe(session.id, {
        logId: before.logId,
        seq: before.events.at(-1)?.seq as number,
      });
      expect(after.complete).toBe(true);
      expect(JSON.stringify(after.events)).toContain('You pasted ***');
    });

    it('cannot be allowed without a value, but denied', async () => {
      const session = await started();
      const result = ask(session);
      const requestId = await pendingId(session.id);
      await expect(
        harness.service.respondToPermission(session.id, requestId, {
          decision: 'allow',
        }),
      ).rejects.toThrow('enter its value');
      await expect(
        harness.service.provideSecret(session.id, requestId, { value: ' ' }),
      ).rejects.toThrow('value');
      expect(harness.approver.hasPending(session.id)).toBe(true);

      await harness.service.respondToPermission(session.id, requestId, {
        decision: 'deny',
        message: 'Use the sandbox',
      });
      expect(await result).toMatchObject({
        isError: true,
        text: expect.stringContaining('Use the sandbox'),
      });
      // Too late now: nothing is stored.
      await expect(
        harness.service.provideSecret(session.id, requestId, { value: SECRET }),
      ).rejects.toThrow('no longer waits');
      expect(harness.service.get(session.id).secrets).toEqual([]);
    });

    it('takes a value only for a request for a secret', async () => {
      harness.secrets.create({ name: 'APP_TOKEN', value: 'app-value-1' });
      const session = await started();
      const reading = session.read.handler(
        { name: 'APP_TOKEN', reason: 'x' },
        { toolUseId: 't1' },
      );
      const requestId = await pendingId(session.id);
      await expect(
        harness.service.provideSecret(session.id, requestId, { value: SECRET }),
      ).rejects.toThrow('no longer waits');
      expect(harness.approver.hasPending(session.id)).toBe(true);
      harness.approver.cancelSession(session.id, 'interrupted');
      await reading;
    });

    it('gives it again without asking, only in its session', async () => {
      const session = await started();
      await entered(session);
      expect((await session.list.handler({}, { toolUseId: 't' })).text).toBe(
        '- API_TOKEN (this session): Token of the API',
      );
      const again = await session.read.handler(
        { name: 'API_TOKEN', reason: 'x' },
        { toolUseId: 't2' },
      );
      expect(readFileSync(pathIn(again.text), 'utf8')).toBe(SECRET);
      expect(harness.approver.requests).toHaveLength(1);

      const other = await started();
      expect(
        (
          await other.read.handler(
            { name: 'API_TOKEN', reason: 'x' },
            { toolUseId: 't3' },
          )
        ).text,
      ).toContain('no secret named');
      expect(() =>
        harness.secrets.own.require(
          other.id,
          harness.secrets.own.list(session.id)[0].id,
        ),
      ).toThrow('no such secret');
    });

    it('replaces a wrong value and still masks the old one', async () => {
      const session = await started();
      await entered(session, 'old-wrong-value');
      const second = await entered(session);
      expect(readFileSync(pathIn(second.text), 'utf8')).toBe(SECRET);
      expect(
        harness.eventsOfType(session.id, 'permission.request')[1].secretRequest
          ?.replaces,
      ).toBe(true);
      expect(harness.service.get(session.id).secrets).toHaveLength(1);
      await say(`old-wrong-value and ${SECRET}`);
      expect(everything(session.id)).toContain('*** and ***');
    });

    it('does not replace a value handed over while the request waited', async () => {
      const session = await started();
      const result = ask(session, 'SIGNING_KEY');
      const requestId = await pendingId(session.id);
      expect((await handedOver(session)).isError).toBeUndefined();
      await expect(
        harness.service.provideSecret(session.id, requestId, { value: SECRET }),
      ).rejects.toThrow('handed over');
      const [secret] = harness.secrets.own.list(session.id);
      expect(harness.service.retrieveSecret(session.id, secret.id).value).toBe(
        PEM,
      );
      harness.approver.cancelSession(session.id, 'interrupted');
      expect((await result).isError).toBe(true);
    });

    it('is not replaced by a value handed over at the same time', async () => {
      const session = await started();
      const asked = ask(session);
      const requestId = await pendingId(session.id);
      await writeFile(join(session.cwd, 'key.txt'), 'value-of-the-agent');
      // The file is still being read when the user enters the value.
      const handingOver = session.handOver.handler(
        {
          path: join(session.cwd, 'key.txt'),
          name: 'API_TOKEN',
          description: 'x',
        },
        { toolUseId: 'h1' },
      );
      await harness.service.provideSecret(session.id, requestId, {
        value: SECRET,
      });
      const refused = await handingOver;
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('The user entered API_TOKEN');
      expect(readFileSync(pathIn((await asked).text), 'utf8')).toBe(SECRET);
    });

    it('does not ask when the session can have no further value', async () => {
      const session = await started();
      for (let index = 0; index < MAX_SESSION_SECRETS; index++) {
        harness.secrets.own.store(session.id, {
          name: 'KEY',
          description: null,
          origin: 'agent',
          value: `value-${index}`,
        });
      }
      const result = await ask(session);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('At most 200');
      expect(harness.approver.requests).toHaveLength(0);
    });

    it('refuses names that are taken or invalid', async () => {
      harness.secrets.create({ name: 'APP_TOKEN', value: 'app-value-1' });
      const session = await started();
      await handedOver(session);
      expect((await ask(session, 'APP_TOKEN')).text).toContain('read_secret');
      expect((await ask(session, 'SIGNING_KEY')).isError).toBe(true);
      expect((await ask(session, 'not a name')).isError).toBe(true);
      await entered(session);
      expect(
        (await handedOver(session, 'other-value', 'API_TOKEN')).isError,
      ).toBe(true);
      expect((await handedOver(session, 'x-value', 'APP_TOKEN')).isError).toBe(
        true,
      );
      expect(harness.approver.requests).toHaveLength(1);
    });
  });

  describe('hand_over_secret', () => {
    it('shows a card without the value, which only the user fetches', async () => {
      const session = await started();
      const result = await handedOver(session);
      expect(result.isError).toBeUndefined();
      expect(result.text).not.toContain('QUJD');
      expect(harness.approver.requests).toHaveLength(0);
      const [event] = harness.eventsOfType(session.id, 'secret.handed_over');
      expect(event).toMatchObject({
        toolUseId: 'h1',
        secret: {
          name: 'SIGNING_KEY',
          origin: 'agent',
          fileName: 'signing.pem',
          binary: false,
          retrievedAt: null,
        },
      });
      const { id } = event.secret;
      expect(harness.service.retrieveSecret(session.id, id)).toEqual({
        value: PEM,
        encoding: 'utf8',
      });
      expect(
        harness.service.get(session.id).secrets?.[0].retrievedAt,
      ).not.toBeNull();
      await say(PEM);
      expect(everything(session.id)).not.toContain('QUJD');
    });

    it('never gives out a value the user entered', async () => {
      const session = await started();
      await entered(session);
      const [secret] = harness.secrets.own.list(session.id);
      expect(() =>
        harness.service.retrieveSecret(session.id, secret.id),
      ).toThrow('not shown again');
    });

    it('keeps content that is not text byte by byte, masked as Base64', async () => {
      const session = await started();
      const content = Buffer.concat([Buffer.from([0, 255]), randomBytes(200)]);
      const result = await handedOver(session, content, 'KEYSTORE');
      expect(result.text).toContain('download');
      const [secret] = harness.secrets.own.list(session.id);
      expect(secret).toMatchObject({ binary: true, length: 202 });
      const value = harness.service.retrieveSecret(session.id, secret.id);
      expect(value.encoding).toBe('base64');
      expect(Buffer.from(value.value, 'base64')).toEqual(content);
      const read = await session.read.handler(
        { name: 'KEYSTORE', reason: 'x' },
        { toolUseId: 't' },
      );
      expect(readFileSync(pathIn(read.text))).toEqual(content);
      await say(`Printed: ${content.toString('base64')}`);
      expect(everything(session.id)).not.toContain(
        content.toString('base64').slice(0, 76),
      );
      expect(() =>
        harness.service.keepSecret(session.id, secret.id, { name: 'KEYSTORE' }),
      ).toThrow('download');
    });

    it('masks the short last line of Base64 without line breaks', async () => {
      const session = await started();
      const content = Buffer.concat([Buffer.from([0, 255]), randomBytes(64)]);
      await handedOver(session, content, 'KEYSTORE');
      const printed = content.toString('base64');
      expect(printed.length - 76).toBe(12);
      await say(`One line: ${printed}.`);
      await say(`Two lines: ${printed.slice(0, 76)}\n${printed.slice(76)}.`);
      expect(everything(session.id)).toContain('One line: ***.');
      expect(everything(session.id)).toContain('Two lines: ***.');
    });

    it('masks a value printed before it was handed over', async () => {
      const session = await started();
      await say(`Created ${SECRET}`);
      expect(await kept(session.id)).toContain(SECRET);
      await handedOver(session, `${SECRET}\n`);
      expect(await kept(session.id)).not.toContain(SECRET);
      expect(await kept(session.id)).toContain('Created ***');
    });

    it('keeps a single line without the line break at its end', async () => {
      const session = await started();
      const keep = async (content: string, name: string) => {
        await handedOver(session, content, name);
        const row = harness.secrets.own.byName(session.id, name);
        harness.service.keepSecret(session.id, row?.id as string, { name });
        const kept = harness.secrets.byName(name);
        return kept && harness.secrets.value(kept);
      };
      expect(await keep(`${SECRET}\n`, 'PASSWORD')).toBe(SECRET);
      expect(await keep(PEM, 'PEM_KEY')).toBe(PEM);
      const [secret] = harness.secrets.own.list(session.id);
      expect(harness.service.retrieveSecret(session.id, secret.id).value).toBe(
        `${SECRET}\n`,
      );
    });

    it('takes paths relative to the working directory, and only files', async () => {
      const session = await started();
      await writeFile(join(session.cwd, 'key.txt'), 'relative-value');
      const handOver = (path: string) =>
        session.handOver.handler(
          { path, name: 'KEY', description: 'x' },
          { toolUseId: null },
        );
      expect((await handOver('key.txt')).isError).toBeUndefined();
      expect((await handOver(keys)).text).toContain('not a regular file');
      expect((await handOver('missing')).isError).toBe(true);
      await writeFile(join(keys, 'empty'), '');
      expect((await handOver(join(keys, 'empty'))).text).toContain('empty');
      await writeFile(join(keys, 'large'), Buffer.alloc(256 * 1024 + 1, 'a'));
      expect((await handOver(join(keys, 'large'))).text).toContain('larger');
      expect(harness.service.get(session.id).secrets).toHaveLength(1);
    });
  });

  it('keeps a secret app-wide, at risk again when that is deleted', async () => {
    harness.secrets.create({ name: 'TAKEN', value: 'app-value-1' });
    const session = await started();
    await entered(session);
    const [{ id }] = harness.secrets.own.list(session.id);
    expect(() =>
      harness.service.keepSecret(session.id, id, { name: 'TAKEN' }),
    ).toThrow('exists');
    expect(harness.secrets.own.atRisk(session.id)).toHaveLength(1);

    const kept = harness.service.keepSecret(session.id, id, {
      name: 'DEPLOY_TOKEN',
      description: 'For deploys',
    });
    expect(kept.secrets?.[0].keptAs).toBe('DEPLOY_TOKEN');
    expect(harness.secrets.own.atRisk(session.id)).toEqual([]);
    const row = harness.secrets.byName('DEPLOY_TOKEN');
    expect(row && harness.secrets.value(row)).toBe(SECRET);
    expect(() =>
      harness.service.keepSecret(session.id, id, { name: 'AGAIN' }),
    ).toThrow('already');

    harness.secrets.remove(harness.secrets.planRemoval(row?.id as string));
    expect(harness.secrets.own.atRisk(session.id)).toHaveLength(1);
  });

  it('removes the file with the process, not the secret', async () => {
    const session = await started();
    const path = pathIn((await entered(session)).text);
    await harness.service.end(session.id);
    await waitFor(() => !existsSync(path));
    expect(harness.service.get(session.id).secrets).toHaveLength(1);
  });
});
