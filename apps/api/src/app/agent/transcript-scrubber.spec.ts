import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { openDatabase, type AppDatabase } from '../db/database';
import { sessions } from '../db/schema';
import { SecretCipher } from '../secrets/secret-cipher';
import { secretMasker, type SecretMasker } from '../secrets/secret-masker';
import { SecretsService } from '../secrets/secrets.service';
import { CodexTranscriptReader } from './codex/codex-runner';
import { SdkTranscriptReader } from './transcript-reader';

const SECRET = 'sk_live_abcdef123';
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('scrubbing transcripts', () => {
  let dir: string;
  const before = process.env['CLAUDE_CONFIG_DIR'];
  const mask = secretMasker([SECRET]);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-scrub-'));
    process.env['CLAUDE_CONFIG_DIR'] = dir;
  });
  afterEach(() => {
    if (before === undefined) {
      delete process.env['CLAUDE_CONFIG_DIR'];
    } else {
      process.env['CLAUDE_CONFIG_DIR'] = before;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const put = (path: string, content: string | Buffer): string => {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { mode: 0o600 });
    return file;
  };
  const scrubClaude = (masker: SecretMasker = mask) =>
    new SdkTranscriptReader().scrub(ID, masker);

  it('rewrites Claude Code’s transcript, subagents and tool results, nothing else', async () => {
    const other = '{"type":"user",  "uuid":"u0","message":{"content":"hi"}}';
    const main = put(
      `projects/-a/${ID}.jsonl`,
      [
        other,
        JSON.stringify({
          type: 'assistant',
          uuid: 'u1',
          parentUuid: 'u0',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: `It is ${SECRET}`, signature: 's' },
              { type: 'thinking', thinking: 'Nothing', signature: 't' },
              { type: 'tool_use', id: 't1', input: { command: `x ${SECRET}` } },
            ],
          },
          toolUseResult: { stdout: SECRET },
        }),
        `{"type":"user","message":"${SECRET} cut`,
        '',
      ].join('\n'),
    );
    const time = new Date('2026-01-02T03:04:05Z');
    utimesSync(main, time, time);
    const agent = put(
      `projects/-b/${ID}/subagents/agent-1.jsonl`,
      `${JSON.stringify({ message: { content: SECRET } })}\n`,
    );
    const result = put(`projects/-a/${ID}/tool-results/r.txt`, `a ${SECRET}`);
    const image = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('x')]);
    const binary = put(`projects/-a/${ID}/tool-results/i.png`, image);
    const task = put(`tasks/${ID}/1.json`, `{"description":"${SECRET}"}`);
    const env = put(`session-env/${ID}/hook.sh`, `export A=${SECRET}\n`);
    const foreign = put('projects/-a/other.jsonl', `"${SECRET}"\n`);

    await scrubClaude();

    const lines = readFileSync(main, 'utf8').split('\n');
    expect(lines[0]).toBe(other);
    expect(JSON.parse(lines[1])).toEqual({
      type: 'assistant',
      uuid: 'u1',
      parentUuid: 'u0',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 's' },
          { type: 'thinking', thinking: 'Nothing', signature: 't' },
          { type: 'tool_use', id: 't1', input: { command: 'x ***' } },
        ],
      },
      toolUseResult: { stdout: '***' },
    });
    expect(lines[2]).toContain('*** cut');
    expect(lines).toHaveLength(4);
    expect(statSync(main).mtime).toEqual(time);
    expect(statSync(main).mode & 0o777).toBe(0o600);
    expect(readFileSync(agent, 'utf8')).toBe('{"message":{"content":"***"}}\n');
    expect(readFileSync(result, 'utf8')).toBe('a ***');
    expect(readFileSync(task, 'utf8')).toBe('{"description":"***"}');
    expect(readFileSync(env, 'utf8')).toBe('export A=***\n');
    expect(readFileSync(binary)).toEqual(image);
    expect(readFileSync(foreign, 'utf8')).toContain(SECRET);
    expect(readdirSync(dirname(main)).sort()).toEqual(
      [ID, `${ID}.jsonl`, 'other.jsonl'].sort(),
    );
  });

  it('masks fields of tools whatever they are called, and keys', async () => {
    const file = put(
      `projects/-a/${ID}.jsonl`,
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 't1',
              input: { id: SECRET, state: SECRET, a: { clientId: SECRET } },
            },
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [{ type: 'text', text: SECRET }],
            },
          ],
        },
        toolUseResult: { status: SECRET, [SECRET]: 1 },
      }),
    );
    await scrubClaude();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 't1',
            input: { id: '***', state: '***', a: { clientId: '***' } },
          },
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'text', text: '***' }],
          },
        ],
      },
      toolUseResult: { status: '***', '***': 1 },
    });
  });

  it('replaces values in files that are not text, and leaves odd files alone', async () => {
    const at = `projects/-a/${ID}/tool-results`;
    const mixed = put(
      `${at}/mixed.txt`,
      Buffer.concat([Buffer.from([0xff, 0x00]), Buffer.from(`${SECRET}é`)]),
    );
    const fake = put(`${at}/fake.zst`, `not zstd ${SECRET}`);
    const outside = put('outside.txt', SECRET);
    symlinkSync(outside, join(dir, at, 'link'));
    await scrubClaude();
    expect(readFileSync(mixed)).toEqual(
      Buffer.concat([Buffer.from([0xff, 0x00]), Buffer.from('***é')]),
    );
    expect(readFileSync(fake, 'utf8')).toBe('not zstd ***');
    expect(readFileSync(outside, 'utf8')).toBe(SECRET);
  });

  it('does not follow a link in place of a session directory', async () => {
    const clone = put('clone/.env', `A=${SECRET}`);
    mkdirSync(join(dir, 'tasks'), { recursive: true });
    symlinkSync(dirname(clone), join(dir, 'tasks', ID));
    await scrubClaude();
    expect(readFileSync(clone, 'utf8')).toBe(`A=${SECRET}`);
  });

  it('shortens only the last line that was cut off, and keeps odd bytes', async () => {
    const file = put(
      `projects/-a/${ID}.jsonl`,
      Buffer.concat([
        Buffer.from('{"broken": pass\n{"a":"'),
        Buffer.from([0xff]),
        Buffer.from(`${SECRET}"}\n{"b":"sk_live`),
      ]),
    );
    await scrubClaude();
    expect(readFileSync(file)).toEqual(
      Buffer.concat([
        Buffer.from('{"broken": pass\n{"a":"'),
        Buffer.from([0xff]),
        Buffer.from('***"}\n{"b":"'),
      ]),
    );
  });

  it('has nothing to do without transcripts and refuses links', async () => {
    await scrubClaude();
    const outside = put('outside.jsonl', `"${SECRET}"`);
    mkdirSync(join(dir, 'projects/-a'), { recursive: true });
    symlinkSync(outside, join(dir, `projects/-a/${ID}.jsonl`));
    await expect(scrubClaude()).rejects.toThrow('is a link');
    expect(readFileSync(outside, 'utf8')).toContain(SECRET);
  });

  it('rewrites Codex’s rollouts, compressed and archived ones too', async () => {
    const line = `${JSON.stringify({
      type: 'response_item',
      payload: { role: 'user', content: [{ text: `x ${SECRET}` }] },
    })}\n`;
    const plain = put(`sessions/2026/01/02/rollout-x-${ID}.jsonl`, line);
    const packed = put(
      `archived_sessions/rollout-y-${ID}.jsonl.zst`,
      zstdCompressSync(line),
    );
    const foreign = put('sessions/2026/01/02/rollout-x-other.jsonl', line);
    const reader = new CodexTranscriptReader(null as never, dir, null as never);
    await reader.scrub(ID, mask);
    const clean = line.replace(SECRET, '***');
    expect(readFileSync(plain, 'utf8')).toBe(clean);
    expect(zstdDecompressSync(readFileSync(packed)).toString()).toBe(clean);
    expect(readFileSync(foreign, 'utf8')).toBe(line);
    expect(existsSync(`${packed}.tmp`)).toBe(false);
  });

  describe('with the scrubber of a session', () => {
    let db: AppDatabase;
    afterEach(() => db.$client.close());

    it('finds values escaped in JSON that is kept as a string', async () => {
      db = openDatabase(':memory:');
      const service = new SecretsService(
        db,
        new SecretCipher(join(dir, 'secrets.key'), undefined),
      );
      const value = 'pä"ss\\word\nline two';
      const { id } = service.create({ name: 'A', value });
      db.insert(sessions)
        .values({ id: ID, status: 'finished', updatedAt: new Date() })
        .run();
      service.grant(ID, id, false);
      const args = JSON.stringify({ command: `echo ${value}` });
      const file = put(
        `projects/-a/${ID}.jsonl`,
        `${JSON.stringify({ payload: { arguments: args } })}\n`,
      );
      const binary = put(
        `projects/-a/${ID}/tool-results/b`,
        Buffer.concat([Buffer.from([0xff]), Buffer.from(value)]),
      );
      await scrubClaude(service.scrubber(ID));
      expect(readFileSync(binary)).toEqual(
        Buffer.concat([Buffer.from([0xff]), Buffer.from('***')]),
      );
      const entry = JSON.parse(readFileSync(file, 'utf8')) as {
        payload: { arguments: string };
      };
      expect(JSON.parse(entry.payload.arguments)).toEqual({
        command: 'echo ***',
      });
    });
  });
});
