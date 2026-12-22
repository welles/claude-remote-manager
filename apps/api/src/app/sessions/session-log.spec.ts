import type { SessionEventInput } from '@claude-remote-manager/shared-types';
import type { StoredEvent } from './session-event.repository';
import { buildHistory, SessionLog } from './session-log';
import type { AgentHistoryEntry } from '../agent/agent-events';

const delta = (text: string, blockIndex = 0): SessionEventInput => ({
  type: 'assistant.delta',
  messageId: 'm1',
  blockIndex,
  text,
  parentToolUseId: null,
});
const notice = (text: string): SessionEventInput => ({
  type: 'notice',
  level: 'info',
  text,
});

describe('SessionLog', () => {
  it('keeps deltas out of the log and as drafts until the block completes', () => {
    const log = new SessionLog();
    log.append({ type: 'user.message', id: 'u', text: 'Hi' });
    expect(log.append(delta('Hel'))).toMatchObject({ seq: 2 });
    log.append(delta('lo'));
    log.append(delta('x', 1));

    let snapshot = log.snapshot();
    expect(snapshot.events.map((event) => event.type)).toEqual([
      'user.message',
    ]);
    expect(snapshot.drafts).toEqual([
      { messageId: 'm1', blockIndex: 0, text: 'Hello', parentToolUseId: null },
      { messageId: 'm1', blockIndex: 1, text: 'x', parentToolUseId: null },
    ]);

    log.append({
      type: 'assistant.text',
      messageId: 'm1',
      blockIndex: 0,
      text: 'Hello!',
      parentToolUseId: null,
    });
    snapshot = log.snapshot();
    expect(snapshot.events.map((event) => event.seq)).toEqual([1, 5]);
    expect(snapshot.drafts.map((draft) => draft.blockIndex)).toEqual([1]);
    expect(log.lastAssistantText).toBe('Hello!');
    log.clearDrafts();
    expect(log.snapshot().drafts).toEqual([]);
  });

  it('returns only newer events for a known position', () => {
    const log = new SessionLog();
    for (let index = 1; index <= 10; index++) {
      log.append(notice(String(index)));
      if (index % 3 === 0) {
        log.append(delta('.')); // seq numbers with gaps in the log
      }
    }
    const all = log.snapshot();
    expect(all.complete).toBe(true);
    expect(all.events).toHaveLength(10);

    for (const event of all.events) {
      const part = log.snapshot({ logId: log.id, seq: event.seq });
      expect(part.complete).toBe(false);
      expect(part.events).toEqual(all.events.filter((e) => e.seq > event.seq));
    }
    expect(log.snapshot({ logId: log.id, seq: 0 }).events).toHaveLength(10);
    // A delta's seq (not in the log) works too.
    expect(log.snapshot({ logId: log.id, seq: 4 }).events[0].seq).toBe(5);
  });

  it('sends everything for another log or an impossible position', () => {
    const log = new SessionLog();
    log.append(notice('a'));
    expect(log.snapshot({ logId: 'other', seq: 1 }).complete).toBe(true);
    expect(log.snapshot({ logId: log.id, seq: 99 }).complete).toBe(true);
  });

  it('finds the last event of a type', () => {
    const log = new SessionLog();
    log.append(notice('a'));
    log.append(notice('b'));
    expect(log.findLast('notice')?.text).toBe('b');
    expect(log.findLast('error')).toBeUndefined();
  });
});

describe('buildHistory', () => {
  const user = (uuid: string, text: string): AgentHistoryEntry => ({
    uuid,
    isUserMessage: true,
    events: [{ type: 'user.message', id: uuid, text }],
  });
  const assistant = (uuid: string, text: string): AgentHistoryEntry => ({
    uuid,
    isUserMessage: false,
    events: [
      {
        type: 'assistant.text',
        messageId: uuid,
        blockIndex: null,
        text,
        parentToolUseId: null,
      },
    ],
  });
  /** The entry of a compaction's summary. */
  const compacted = (uuid: string): AgentHistoryEntry => ({
    uuid,
    isUserMessage: false,
    events: [
      {
        type: 'conversation.compacted',
        id: uuid,
        trigger: null,
        preTokens: null,
        summary: 's',
      },
    ],
  });
  const stored = (
    text: string,
    uuid: string | null,
    userId: string | null,
  ): StoredEvent => ({
    event: notice(text),
    anchor: { uuid, userId },
    createdAt: new Date('2026-01-01T00:00:00Z'),
  });
  const texts = (items: ReturnType<typeof buildHistory>) =>
    items.map(({ event }) =>
      event.type === 'notice'
        ? `notice:${event.text}`
        : event.type === 'user.message' || event.type === 'assistant.text'
          ? event.text
          : event.type,
    );

  it('places stored events after their anchor entry', () => {
    const items = buildHistory(
      [
        user('u1', 'q1'),
        assistant('a1', 'r1'),
        user('u2', 'q2'),
        assistant('a2', 'r2'),
      ],
      [
        stored('after a1', 'a1', 'u1'),
        stored('turn 1 end', 'lost', 'u1'),
        stored('after u2', 'u2', 'u2'),
        stored('unanchored', null, null),
      ],
    );
    expect(texts(items)).toEqual([
      'q1',
      'r1',
      'notice:after a1',
      'notice:turn 1 end',
      'q2',
      'notice:after u2',
      'r2',
      'notice:unanchored',
    ]);
  });

  it('places events whose turn was compacted away before the conversation', () => {
    const items = buildHistory(
      [compacted('summary'), user('u2', 'q2'), assistant('a2', 'r2')],
      [
        stored('old review', 'gone-1', 'gone-1'),
        stored('old restart', null, null),
        stored('older turn', 'gone-2', 'gone-1'),
        stored('after a2', 'a2', 'u2'),
        stored('restart', null, null),
      ],
    );
    expect(texts(items)).toEqual([
      'notice:old review',
      'notice:old restart',
      'notice:older turn',
      'conversation.compacted',
      'q2',
      'r2',
      'notice:after a2',
      'notice:restart',
    ]);
  });

  it('keeps an event with an unknown anchor after the stored event before it', () => {
    const items = buildHistory(
      [user('u1', 'q1'), assistant('a1', 'r1'), user('u2', 'q2')],
      [
        stored('turn 1', 'a1', 'u1'),
        stored('never reached the transcript', 'lost', 'lost'),
        stored('turn 2', 'u2', 'u2'),
      ],
    );
    expect(texts(items)).toEqual([
      'q1',
      'r1',
      'notice:turn 1',
      'notice:never reached the transcript',
      'q2',
      'notice:turn 2',
    ]);
  });

  it('keeps the newest event at the end when its message never reached the transcript', () => {
    const items = buildHistory(
      [compacted('summary'), user('u2', 'q2'), assistant('a2', 'r2')],
      [
        stored('old review', 'gone', 'gone'),
        stored('after a2', 'a2', 'u2'),
        stored('failed to start', 'lost', 'lost'),
      ],
    );
    expect(texts(items)).toEqual([
      'notice:old review',
      'conversation.compacted',
      'q2',
      'r2',
      'notice:after a2',
      'notice:failed to start',
    ]);
  });

  it('keeps trailing events at the end when a turn without stored events came before', () => {
    const items = buildHistory(
      [
        user('u1', 'q1'),
        assistant('a1', 'r1'),
        user('u2', 'q2'),
        assistant('a2', 'r2'),
      ],
      [
        stored('turn 1', 'a1', 'u1'),
        stored('restart', null, null),
        stored('failed to start', 'lost', 'lost'),
      ],
    );
    // Also when nothing can be placed.
    expect(
      texts(
        buildHistory(
          [user('u1', 'q1'), assistant('a1', 'r1')],
          [
            stored('restart', null, null),
            stored('failed to start', 'lost', 'lost'),
          ],
        ),
      ),
    ).toEqual(['q1', 'r1', 'notice:restart', 'notice:failed to start']);
    expect(texts(items)).toEqual([
      'q1',
      'r1',
      'notice:turn 1',
      'q2',
      'r2',
      'notice:restart',
      'notice:failed to start',
    ]);
  });

  it('places events from before a compaction first when nothing was placed since', () => {
    const items = buildHistory(
      [compacted('summary'), assistant('a2', 'r2')],
      [stored('old review', 'gone', 'gone'), stored('restart', null, null)],
    );
    expect(texts(items)).toEqual([
      'notice:old review',
      'conversation.compacted',
      'r2',
      'notice:restart',
    ]);
  });

  it('keeps an unanchored event in order, but an answer after its request', () => {
    const at = new Date('2026-01-01T00:00:00Z');
    const items = buildHistory(
      [user('u1', 'q1'), assistant('a1', 'r1'), user('u2', 'q2')],
      [
        stored('turn 1', 'a1', 'u1'),
        stored('restart', null, null),
        {
          event: {
            type: 'message.dequeued',
            id: 'm',
            outcome: 'withdrawn',
            reason: null,
          },
          anchor: { uuid: null, userId: null },
          createdAt: at,
        },
        stored('turn 2', 'u2', 'u2'),
      ],
    );
    expect(texts(items)).toEqual([
      'q1',
      'r1',
      'notice:turn 1',
      'notice:restart',
      'q2',
      'notice:turn 2',
      'message.dequeued',
    ]);
  });

  it('places a restart after the turn it interrupted', () => {
    const items = buildHistory(
      [
        user('u1', 'q1'),
        assistant('a1', 'r1'),
        assistant('b1', 'more'),
        user('u2', 'q2'),
      ],
      [
        stored('diff', 'a1', 'u1'),
        stored('restart', null, null),
        stored('turn 2', 'u2', 'u2'),
      ],
    );
    expect(texts(items)).toEqual([
      'q1',
      'r1',
      'notice:diff',
      'more',
      'notice:restart',
      'q2',
      'notice:turn 2',
    ]);
  });

  it('drops the stored notice of a compaction the transcript has', () => {
    const notice = stored(
      'Conversation compacted (auto, 5 tokens before).',
      'u1',
      'u1',
    );
    expect(
      texts(buildHistory([user('u1', 'q1'), compacted('c')], [notice])),
    ).toEqual(['q1', 'conversation.compacted']);
    expect(texts(buildHistory([user('u1', 'q1')], [notice]))).toHaveLength(2);
    // One before the part that could be read stays.
    const older = stored(
      'Conversation compacted (auto, 4 tokens before).',
      'gone',
      'gone',
    );
    expect(
      texts(buildHistory([compacted('c'), user('u1', 'q1')], [older, notice])),
    ).toEqual([
      'notice:Conversation compacted (auto, 4 tokens before).',
      'conversation.compacted',
      'q1',
    ]);
    // Also when the one shown has no notice (newer ones have none).
    expect(
      texts(buildHistory([compacted('c'), user('u1', 'q1')], [older])),
    ).toHaveLength(3);
  });

  it('dates stored events and leaves transcript events undated', () => {
    const items = buildHistory([user('u1', 'q')], [stored('n', 'u1', 'u1')]);
    expect(items.map((item) => item.at)).toEqual([
      null,
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('keeps only the newest prompt suggestion', () => {
    const suggestion = (text: string, uuid: string): StoredEvent => ({
      event: { type: 'prompt.suggestion', text },
      anchor: { uuid, userId: null },
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const items = buildHistory(
      [user('u2', 'q2'), assistant('a2', 'r2')],
      // The first one's entry was compacted away.
      [suggestion('old', 'gone'), suggestion('new', 'a2')],
    );
    expect(
      items.flatMap(({ event }) =>
        event.type === 'prompt.suggestion' ? [event.text] : [],
      ),
    ).toEqual(['new']);
  });

  it('drops a prompt suggestion whose turn is no longer in the transcript', () => {
    const items = buildHistory(
      [user('u2', 'q2'), assistant('a2', 'r2')],
      [
        {
          event: { type: 'prompt.suggestion', text: 'answered' },
          anchor: { uuid: 'gone', userId: 'gone-too' },
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    );
    expect(texts(items)).toEqual(['q2', 'r2']);
  });

  it('never places a dequeued message before it was queued', () => {
    const at = new Date('2026-01-01T00:00:00Z');
    const items = buildHistory(
      [user('u1', 'q1'), assistant('a1', 'r1'), user('m2', 'q2')],
      [
        // Anchored to a subagent's message, which is not in the transcript.
        {
          event: { type: 'message.queued', id: 'm2', text: 'q2' },
          anchor: { uuid: 'subagent', userId: 'u1' },
          createdAt: at,
        },
        {
          event: {
            type: 'message.dequeued',
            id: 'm2',
            outcome: 'sent',
            reason: null,
          },
          anchor: { uuid: 'a1', userId: 'u1' },
          createdAt: at,
        },
      ],
    );
    expect(texts(items)).toEqual([
      'q1',
      'r1',
      'message.queued',
      'message.dequeued',
      'q2',
    ]);
  });

  it('keeps stored events without a transcript', () => {
    expect(
      texts(buildHistory([], [stored('failed to start', 'x', 'x')])),
    ).toEqual(['notice:failed to start']);
  });
});
