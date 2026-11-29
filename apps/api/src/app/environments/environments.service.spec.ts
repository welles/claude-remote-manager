import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { openDatabase, type AppDatabase } from '../db/database';
import {
  accounts,
  environmentEntries,
  environments,
  sessions,
} from '../db/schema';
import { EnvironmentsService } from './environments.service';
import { SecretCipher } from './secret-cipher';

describe('EnvironmentsService', () => {
  let db: AppDatabase;
  let dir: string;
  let service: EnvironmentsService;

  beforeEach(() => {
    db = openDatabase(':memory:');
    dir = mkdtempSync(join(tmpdir(), 'crm-environments-'));
    service = new EnvironmentsService(
      db,
      new SecretCipher(join(dir, 'key'), undefined),
    );
  });
  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const addSession = (environmentId: string, archived = false) => {
    const id = randomUUID();
    db.insert(sessions)
      .values({
        id,
        title: `Session ${id.slice(0, 4)}`,
        status: 'finished',
        updatedAt: new Date(),
        environmentId,
        archivedAt: archived ? new Date() : null,
      })
      .run();
    return id;
  };

  it('stores secrets encrypted and never returns them', () => {
    const created = service.create({
      name: ' Stripe ',
      instructions: 'Use the test mode.',
      variables: [
        { name: 'STRIPE_KEY', secret: true, value: 'sk_test_123456' },
        { name: 'API_BASE_URL', secret: false, value: 'https://api.test' },
      ],
      files: [
        {
          variable: 'GOOGLE_APPLICATION_CREDENTIALS',
          fileName: 'credentials.json',
          secret: true,
          content: '{"private_key":"PRIVATEKEY"}',
        },
      ],
    });
    expect(created.name).toBe('Stripe');
    expect(created.variables).toEqual([
      expect.objectContaining({
        name: 'STRIPE_KEY',
        secret: true,
        value: null,
        length: 14,
      }),
      expect.objectContaining({
        name: 'API_BASE_URL',
        value: 'https://api.test',
      }),
    ]);
    expect(created.files[0]).toEqual(
      expect.objectContaining({ content: null, fileName: 'credentials.json' }),
    );
    expect(JSON.stringify(service.list())).not.toContain('sk_test_123456');
    const rows = db.select().from(environmentEntries).all();
    expect(JSON.stringify(rows)).not.toContain('sk_test_123456');
    expect(JSON.stringify(rows)).not.toContain('PRIVATEKEY');

    const launch = service.forLaunch(created.id);
    expect(launch?.variables).toEqual({
      STRIPE_KEY: 'sk_test_123456',
      API_BASE_URL: 'https://api.test',
    });
    expect(launch?.files).toEqual([
      {
        variable: 'GOOGLE_APPLICATION_CREDENTIALS',
        fileName: 'credentials.json',
        content: '{"private_key":"PRIVATEKEY"}',
      },
    ]);
    const mask = service.masker(created.id);
    expect(mask('key sk_test_123456 at https://api.test')).toBe(
      'key *** at https://api.test',
    );
  });

  it('keeps a secret without new value, also when renamed', () => {
    const created = service.create({
      name: 'A',
      variables: [{ name: 'TOKEN', secret: true, value: 'secret-value' }],
    });
    const id = created.variables[0].id;
    const updated = service.update(created.id, {
      name: 'A',
      variables: [{ id, name: 'NEW_TOKEN', secret: true }],
    });
    expect(updated.variables[0].id).toBe(id);
    expect(service.forLaunch(created.id)?.variables).toEqual({
      NEW_TOKEN: 'secret-value',
    });
    // Turning the switch off never reveals the stored value.
    expect(() =>
      service.update(created.id, {
        name: 'A',
        variables: [{ id, name: 'NEW_TOKEN', secret: false }],
      }),
    ).toThrow('enter its value again');
    // A new secret needs a value.
    expect(() =>
      service.update(created.id, {
        name: 'A',
        variables: [{ name: 'OTHER', secret: true }],
      }),
    ).toThrow(BadRequestException);
    // Left out: deleted.
    expect(service.update(created.id, { name: 'A' }).variables).toEqual([]);
  });

  it('rejects reserved, invalid and duplicate names', () => {
    for (const name of [
      'PATH',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'CRM_X',
      '1A',
      'A-B',
      'GH_TOKEN',
      'GITHUB_TOKEN',
    ]) {
      expect(() =>
        service.create({
          name: 'X',
          variables: [{ name, secret: false, value: 'v' }],
        }),
      ).toThrow(BadRequestException);
    }
    expect(() =>
      service.create({
        name: 'X',
        variables: [{ name: 'A', secret: false, value: 'v' }],
        files: [{ variable: 'A', fileName: 'a', secret: false, content: 'x' }],
      }),
    ).toThrow('more than once');
    expect(() =>
      service.create({
        name: 'X',
        files: [
          { variable: 'A', fileName: '../a', secret: false, content: 'x' },
        ],
      }),
    ).toThrow(BadRequestException);
    // The older fields are Claude Code's presets: its modes, never Codex's.
    for (const permissionMode of [
      'untrusted',
      'on-request',
      'never',
    ] as const) {
      expect(() => service.create({ name: 'X', permissionMode })).toThrow(
        BadRequestException,
      );
    }
    expect(
      service.create({ name: 'Plan', permissionMode: 'plan', model: 'opus' })
        .presets['claude-code'],
    ).toEqual({ model: 'opus', permissionMode: 'plan', accountId: null });
    service.create({ name: 'X' });
    expect(() => service.create({ name: 'X' })).toThrow(ConflictException);
  });

  it('keeps presets per engine, each in its own terms', () => {
    const created = service.create({
      name: 'Both',
      presetEngine: 'codex',
      presets: {
        'claude-code': { model: 'sonnet', permissionMode: 'acceptEdits' },
        codex: { model: 'gpt-5.4', permissionMode: 'on-request' },
      },
    });
    expect(created.presetEngine).toBe('codex');
    expect(created.presets).toEqual({
      'claude-code': {
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        accountId: null,
      },
      codex: {
        model: 'gpt-5.4',
        permissionMode: 'on-request',
        accountId: null,
      },
    });
    expect(service.get(created.id).presets.codex.model).toBe('gpt-5.4');

    // Saving replaces them: an engine left out has none.
    const updated = service.update(created.id, {
      name: 'Both',
      presets: { codex: { permissionMode: 'never' } },
    });
    expect(updated.presetEngine).toBeNull();
    expect(updated.presets).toEqual({
      'claude-code': { model: null, permissionMode: null, accountId: null },
      codex: { model: null, permissionMode: 'never', accountId: null },
    });

    // Each engine's modes only; known engines only.
    for (const request of [
      { presets: { codex: { permissionMode: 'plan' } } },
      { presets: { 'claude-code': { permissionMode: 'never' } } },
      { presets: { gemini: {} } },
      { presets: { codex: { model: 'no spaces' } } },
      { presets: [] },
      { presetEngine: 'gemini' },
    ]) {
      expect(() => service.create({ name: 'X', ...request } as never)).toThrow(
        BadRequestException,
      );
    }
  });

  it('update with only top-level fields keeps Codex presets and presetEngine', () => {
    const created = service.create({
      name: 'Old',
      presetEngine: 'codex',
      presets: {
        'claude-code': { model: 'sonnet' },
        codex: { model: 'gpt-5.4', permissionMode: 'never' },
      },
    });
    expect(created.model).toBe('sonnet');
    // As a client from before the presets per engine saves it.
    const updated = service.update(created.id, {
      name: 'Old',
      model: 'haiku',
      permissionMode: 'plan',
    });
    expect(updated.presetEngine).toBe('codex');
    expect(updated.presets).toEqual({
      'claude-code': {
        model: 'haiku',
        permissionMode: 'plan',
        accountId: null,
      },
      codex: { model: 'gpt-5.4', permissionMode: 'never', accountId: null },
    });
    expect(updated).toMatchObject({ model: 'haiku', permissionMode: 'plan' });
  });

  it("keeps an account preset per engine, of the engine's provider", () => {
    db.insert(accounts)
      .values([
        { id: 'claude-2', provider: 'claude', name: 'Work', position: 1 },
        { id: 'gpt-1', provider: 'chatgpt', name: 'ChatGPT', position: 2 },
      ])
      .run();
    const created = service.create({
      name: 'Accounts',
      presets: {
        'claude-code': { accountId: 'claude-2' },
        codex: { accountId: 'gpt-1' },
      },
    });
    expect(created.presets['claude-code'].accountId).toBe('claude-2');
    expect(created.presets.codex.accountId).toBe('gpt-1');
    const row = db
      .select()
      .from(environments)
      .where(eq(environments.id, created.id))
      .get();
    expect(row && service.presetAccount(row, 'codex')).toBe('gpt-1');
    expect(row && service.presetAccount(row, 'claude-code')).toBe('claude-2');

    // Left out (an older client, or with the whole engine): kept.
    const kept = service.update(created.id, {
      name: 'Accounts',
      presets: { 'claude-code': { model: 'opus' } },
    });
    expect(kept.presets['claude-code']).toEqual({
      model: 'opus',
      permissionMode: null,
      accountId: 'claude-2',
    });
    expect(kept.presets.codex.accountId).toBe('gpt-1');
    expect(
      service.update(created.id, { name: 'Accounts', model: 'haiku' }).presets
        .codex.accountId,
    ).toBe('gpt-1');

    // null clears it.
    expect(
      service.update(created.id, {
        name: 'Accounts',
        presets: { codex: { accountId: null } },
      }).presets.codex.accountId,
    ).toBeNull();

    // Only accounts of the engine's provider.
    for (const presets of [
      { codex: { accountId: 'claude-2' } },
      { 'claude-code': { accountId: 'gpt-1' } },
      { 'claude-code': { accountId: 'missing' } },
      { 'claude-code': { accountId: 42 } },
    ]) {
      expect(() => service.create({ name: 'X', presets } as never)).toThrow(
        BadRequestException,
      );
    }

    // A removed account is no longer the preset.
    db.delete(accounts).where(eq(accounts.id, 'claude-2')).run();
    expect(service.get(created.id).presets['claude-code'].accountId).toBeNull();
  });

  it('rejects an entry ID given twice', () => {
    const created = service.create({
      name: 'A',
      variables: [{ name: 'TOKEN', secret: true, value: 'secret-value' }],
    });
    const id = created.variables[0].id;
    expect(() =>
      service.update(created.id, {
        name: 'A',
        variables: [
          { id, name: 'ONE', secret: true },
          { id, name: 'TWO', secret: true },
        ],
      }),
    ).toThrow(BadRequestException);
  });

  it('has at most one default', () => {
    const a = service.create({ name: 'A', isDefault: true });
    const b = service.create({ name: 'B', isDefault: true });
    expect(service.get(a.id).isDefault).toBe(false);
    expect(service.get(b.id).isDefault).toBe(true);
    // Unchanged when left out.
    expect(service.update(b.id, { name: 'B2' }).isDefault).toBe(true);
  });

  it('checks preset repositories', () => {
    expect(() =>
      service.create({
        name: 'A',
        repositories: [{ repositoryId: randomUUID() }],
      }),
    ).toThrow('not found');
  });

  it('is deleted only when no session uses it, archived ones included', () => {
    const environment = service.create({ name: 'A' });
    const active = addSession(environment.id);
    const archived = addSession(environment.id, true);
    expect(service.get(environment.id).sessions).toHaveLength(2);
    expect(() => service.remove(environment.id)).toThrow(ConflictException);
    db.update(sessions)
      .set({ archivedAt: new Date() })
      .where(eq(sessions.id, active))
      .run();
    // Archived sessions keep it too: their history holds the secrets.
    expect(() => service.remove(environment.id)).toThrow('(archived)');
    db.delete(sessions).where(eq(sessions.id, active)).run();
    db.delete(sessions).where(eq(sessions.id, archived)).run();
    service.remove(environment.id);
    expect(service.list()).toEqual([]);
  });

  it('checks the environment of a new session', () => {
    expect(service.requireForSession(undefined)).toBeNull();
    expect(() => service.requireForSession('x')).toThrow(BadRequestException);
    expect(() => service.requireForSession(randomUUID())).toThrow('not found');
    const environment = service.create({ name: 'A', setupScript: 'echo hi' });
    expect(service.requireForSession(environment.id)?.setupScript).toBe(
      'echo hi',
    );
    expect(service.summary(environment.id)).toEqual({
      id: environment.id,
      name: 'A',
    });
  });
});
