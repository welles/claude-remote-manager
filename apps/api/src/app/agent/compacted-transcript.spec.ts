import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  GetSessionMessagesOptions,
  SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { withCompactedMessages } from './compacted-transcript';

const ID = '11111111-1111-4111-8111-111111111111';
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * The real SDK on entries of a transcript, in a process of its own (it is an
 * ES module): an SDK update that reads transcripts differently fails here.
 */
const sdk = {
  getSessionMessages: async (
    id: string,
    options?: GetSessionMessagesOptions,
  ): Promise<SessionMessage[]> => {
    const entries = await options?.sessionStore?.load({
      projectKey: 'p',
      sessionId: id,
    });
    const script = `
      import { readFileSync } from 'node:fs';
      import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
      const entries = JSON.parse(readFileSync(0, 'utf8'));
      const messages = await getSessionMessages(${JSON.stringify(id)}, {
        dir: '/p',
        sessionStore: { append: async () => {}, load: async () => entries },
      });
      process.stdout.write(JSON.stringify(messages));`;
    return JSON.parse(
      execFileSync(
        process.execPath,
        ['--input-type=module', '--eval', script],
        { input: JSON.stringify(entries), encoding: 'utf8', cwd: __dirname },
      ),
    ) as SessionMessage[];
  },
};

let time = 0;
const line = (
  n: number,
  parent: number | null,
  fields: Record<string, unknown>,
) => ({
  uuid: uuid(n),
  parentUuid: parent === null ? null : uuid(parent),
  isSidechain: false,
  sessionId: ID,
  cwd: '/p',
  version: '2.0.0',
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, time++)).toISOString(),
  ...fields,
});
const user = (n: number, parent: number | null, content: string) =>
  line(n, parent, { type: 'user', message: { role: 'user', content } });
const assistant = (n: number, parent: number, text: string) =>
  line(n, parent, {
    type: 'assistant',
    message: {
      id: `m${n}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  });
/** A compaction (boundary `n`, summary `n + 1`) that kept message `kept`. */
const compaction = (n: number, kept: number, trigger: string) => [
  line(n, null, {
    type: 'system',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    logicalParentUuid: uuid(kept),
    compactMetadata: {
      trigger,
      preTokens: n * 100,
      preservedSegment: {
        headUuid: uuid(kept),
        anchorUuid: uuid(n + 1),
        tailUuid: uuid(kept),
      },
      preservedMessages: {
        anchorUuid: uuid(n + 1),
        uuids: [uuid(kept)],
        allUuids: [uuid(kept)],
      },
    },
  }),
  {
    ...user(n + 1, n, 'This session is being continued from a previous one.'),
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
  },
];

const ENTRIES = [
  user(1, null, 'q1'),
  assistant(2, 1, 'r1'),
  ...compaction(10, 2, 'auto'),
  user(12, 2, 'q2'),
  assistant(13, 12, 'r2'),
  ...compaction(20, 13, 'manual'),
  user(22, 13, 'q3'),
  assistant(23, 22, 'r3'),
];

describe('withCompactedMessages', () => {
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'crm-transcript-'));
  });
  afterEach(() => rmSync(configDir, { recursive: true, force: true }));

  const write = (entries: object[], tail = '') => {
    const folder = join(configDir, 'projects', '-p');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `${ID}.jsonl`),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join('') + tail,
    );
  };
  const read = (entries: object[]) =>
    sdk.getSessionMessages(ID, {
      sessionStore: {
        append: () => Promise.resolve(),
        load: () => Promise.resolve(entries as never),
      },
    });

  it('puts the parts before each compaction in front, each message once', async () => {
    // Also with a line that is just being written.
    write(ENTRIES, '{"type":"user","uu');
    const messages = await read(ENTRIES);
    // What Claude still has: the SDK leaves the rest out.
    expect(messages.map((message) => message.uuid)).not.toContain(uuid(1));

    const all = await withCompactedMessages(sdk, messages, ID, configDir);

    expect(all.map((message) => message.uuid)).toEqual(
      [1, 2, 11, 12, 13, 21, 22, 23].map(uuid),
    );
    expect(
      all.flatMap(({ compaction: found }) => (found ? [found] : [])),
    ).toEqual([
      { trigger: 'auto', preTokens: 1000 },
      { trigger: 'manual', preTokens: 2000 },
    ]);
  });

  it('reads each part once, however many compactions there are', async () => {
    const entries: ReturnType<typeof line>[] = [
      user(1, null, 'q'),
      assistant(2, 1, 'r'),
    ];
    for (let n = 10; n <= 50; n += 10) {
      const kept = n === 10 ? 2 : n - 7;
      entries.push(
        ...compaction(n, kept, 'auto'),
        user(n + 2, kept, 'q'),
        assistant(n + 3, n + 2, 'r'),
      );
    }
    write(entries);
    const messages = await read(entries);
    const sizes: number[] = [];
    const counting = {
      getSessionMessages: async (
        id: string,
        options?: GetSessionMessagesOptions,
      ) => {
        const part = await options?.sessionStore?.load({
          projectKey: 'p',
          sessionId: id,
        });
        sizes.push(part?.length ?? 0);
        return sdk.getSessionMessages(id, options);
      },
    };

    const all = await withCompactedMessages(counting, messages, ID, configDir);

    expect(all.map((message) => message.uuid)).toEqual(
      [1, 2, ...[10, 20, 30, 40, 50].flatMap((n) => [n + 1, n + 2, n + 3])].map(
        uuid,
      ),
    );
    expect(sizes).toEqual([2, 5, 5, 5, 5]);
  });

  it('has every summary when compactions in a row keep the same message', async () => {
    const entries = [
      user(1, null, 'q'),
      assistant(2, 1, 'r'),
      ...compaction(10, 2, 'auto'),
      ...compaction(20, 2, 'manual'),
      ...compaction(30, 2, 'auto'),
      user(32, 2, 'q2'),
      assistant(33, 32, 'r2'),
      ...compaction(40, 33, 'auto'),
      user(42, 33, 'q3'),
    ];
    write(entries);

    const all = await withCompactedMessages(
      sdk,
      await read(entries),
      ID,
      configDir,
    );

    expect(all.map((message) => message.uuid)).toEqual(
      [1, 2, 11, 21, 31, 32, 33, 41, 42].map(uuid),
    );
  });

  it('finds the kept messages of a compaction that names only the first and last', async () => {
    const [boundary, summary] = compaction(10, 3, 'auto');
    const { preservedMessages, ...metadata } = (
      boundary as unknown as {
        compactMetadata: Record<string, Record<string, unknown>>;
      }
    ).compactMetadata;
    expect(preservedMessages).toBeDefined();
    metadata['preservedSegment']['headUuid'] = uuid(2);
    const entries = [
      user(1, null, 'q'),
      assistant(2, 1, 'r'),
      assistant(3, 2, 'r, too'),
      { ...boundary, compactMetadata: metadata },
      summary,
      user(12, 3, 'q2'),
      ...compaction(20, 12, 'auto'),
      user(22, 12, 'q3'),
    ];
    write(entries);

    const all = await withCompactedMessages(
      sdk,
      await read(entries),
      ID,
      configDir,
    );

    expect(all.map((message) => message.uuid)).toEqual(
      [1, 2, 3, 11, 12, 21, 22].map(uuid),
    );
  });

  it('does not look for a file of a session that was never compacted', async () => {
    const messages = await read(ENTRIES.slice(0, 2));
    expect(messages).toHaveLength(2);
    await expect(
      withCompactedMessages(sdk, messages, ID, join(configDir, 'missing')),
    ).resolves.toBe(messages);
  });

  it('leaves the messages as they are when the file has others', async () => {
    write(ENTRIES.slice(0, 2));
    const messages = await read(ENTRIES);
    await expect(
      withCompactedMessages(sdk, messages, ID, configDir),
    ).resolves.toBe(messages);
  });
});
