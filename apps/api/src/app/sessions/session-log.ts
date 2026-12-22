import { randomUUID } from 'node:crypto';
import type {
  AssistantDraft,
  LogPosition,
  SessionEvent,
  SessionEventInput,
} from '@claude-remote-manager/shared-types';
import type { StoredEvent } from './session-event.repository';
import type { AgentHistoryEntry } from '../agent/agent-events';

/** What a subscriber gets: whole log or the part after its position. */
export interface LogSnapshot {
  logId: string;
  complete: boolean;
  events: SessionEvent[];
  drafts: AssistantDraft[];
}

const draftKey = (messageId: string, blockIndex: number) =>
  `${messageId}:${blockIndex}`;

/**
 * The event log of a session in this server process. Streamed text deltas
 * are not kept: only the text of blocks still streaming (drafts), which a
 * complete `assistant.text` event replaces in constant time.
 */
export class SessionLog {
  private id_ = randomUUID();
  private events_: SessionEvent[] = [];
  private readonly drafts = new Map<string, AssistantDraft>();
  private nextSeq = 1;
  private lastText: string | null = null;

  /** Positions in the log count only with the same ID (see {@link rewrite}). */
  get id(): string {
    return this.id_;
  }

  /** All events of the log, oldest first (do not modify). */
  get events(): readonly SessionEvent[] {
    return this.events_;
  }

  /** Text of the last complete assistant text block. */
  get lastAssistantText(): string | null {
    return this.lastText;
  }

  /** Adds an event (deltas only update drafts) and returns it with seq. */
  append(
    input: SessionEventInput,
    at: string | null = new Date().toISOString(),
  ): SessionEvent {
    const event = { ...input, seq: this.nextSeq++, at } as SessionEvent;
    if (event.type === 'assistant.delta') {
      const key = draftKey(event.messageId, event.blockIndex);
      const draft = this.drafts.get(key);
      this.drafts.set(key, {
        messageId: event.messageId,
        blockIndex: event.blockIndex,
        text: (draft?.text ?? '') + event.text,
        parentToolUseId: event.parentToolUseId,
      });
      return event;
    }
    if (event.type === 'assistant.text') {
      if (event.blockIndex !== null) {
        this.drafts.delete(draftKey(event.messageId, event.blockIndex));
      }
      this.lastText = event.text;
    }
    this.events_.push(event);
    return event;
  }

  /**
   * Replaces events and drafts by what `change` returns (the same object:
   * unchanged). If one changed, the log gets a new ID, so clients that
   * reconnect get all of it instead of only what they missed.
   */
  rewrite(
    change: (event: SessionEvent) => SessionEvent,
    changeText: (text: string) => string,
  ): void {
    const events = this.events_.map(change);
    let changed = events.some((event, index) => event !== this.events_[index]);
    for (const [key, draft] of this.drafts) {
      const text = changeText(draft.text);
      if (text !== draft.text) {
        this.drafts.set(key, { ...draft, text });
        changed = true;
      }
    }
    if (this.lastText !== null) {
      this.lastText = changeText(this.lastText);
    }
    if (changed) {
      this.events_ = events;
      this.id_ = randomUUID();
    }
  }

  /** Drops drafts of an ended process; their text will never complete. */
  clearDrafts(): void {
    this.drafts.clear();
  }

  /** Last event of a type, e.g. the latest context usage. */
  findLast<T extends SessionEvent['type']>(
    type: T,
  ): Extract<SessionEvent, { type: T }> | undefined {
    for (let index = this.events_.length - 1; index >= 0; index--) {
      const event = this.events_[index];
      if (event.type === type) {
        return event as Extract<SessionEvent, { type: T }>;
      }
    }
    return undefined;
  }

  snapshot(after?: LogPosition): LogSnapshot {
    const drafts = [...this.drafts.values()];
    if (!after || after.logId !== this.id || after.seq >= this.nextSeq) {
      return {
        logId: this.id,
        complete: true,
        events: [...this.events_],
        drafts,
      };
    }
    return {
      logId: this.id,
      complete: false,
      events: this.events_.slice(this.firstIndexAfter(after.seq)),
      drafts,
    };
  }

  /** Index of the first event with a seq greater than `seq` (binary search). */
  private firstIndexAfter(seq: number): number {
    let low = 0;
    let high = this.events_.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.events_[middle].seq <= seq) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  }
}

/** An event to put into a rebuilt log, with its time if known. */
export interface HistoryItem {
  event: SessionEventInput;
  at: string | null;
}

/**
 * Events that only complete an earlier one, where that one is shown. Placed
 * at the end when their place is unknown, so never before it.
 */
const CLOSING_EVENT_TYPES: ReadonlySet<SessionEventInput['type']> = new Set([
  'message.dequeued',
  'permission.resolved',
  'review.finished',
]);

/** The notice of a compaction stored before it was an event of its own. */
const COMPACTION_NOTICE = /^Conversation compacted \(/;

/**
 * Merges the transcript (conversation, without timestamps) with the stored
 * app events. A stored event goes right after the transcript entry it was
 * anchored to; if that entry is unknown, at the end of its user message's
 * turn. If that is unknown too, or it has no anchor (e.g. a restart
 * notice), it keeps its place among the stored events: after the one before
 * it (without an anchor: after that one's turn, which a restart ended) if a
 * later one can be placed, else at the end (e.g. a failed start,
 * whose message never reached the transcript).
 *
 * The conversation starts with a compaction only when what came before could
 * not be read. The events of that part then go before it.
 * Of the prompt suggestions only the newest is kept, and only if it can be
 * placed (with a transcript).
 */
export function buildHistory(
  entries: AgentHistoryEntry[],
  stored: StoredEvent[],
): HistoryItem[] {
  // Only the newest prompt suggestion can still apply; an older one placed
  // later (its entry compacted away) would otherwise win.
  const newestSuggestion = stored.findLast(
    (item) => item.event.type === 'prompt.suggestion',
  );
  stored = stored.filter(
    (item) =>
      item.event.type !== 'prompt.suggestion' || item === newestSuggestion,
  );
  const entryIds = new Set(entries.map((entry) => entry.uuid));
  const userIds = new Set(
    entries.filter((entry) => entry.isUserMessage).map((entry) => entry.uuid),
  );
  const afterEntry = new Map<string, StoredEvent[]>();
  const endOfTurn = new Map<string, StoredEvent[]>();
  const first: StoredEvent[] = [];
  const last: StoredEvent[] = [];
  const listOf = (
    map: Map<string, StoredEvent[]>,
    key: string,
  ): StoredEvent[] => {
    const list = map.get(key) ?? [];
    map.set(key, list);
    return list;
  };
  /** The list an event's anchor puts it in, `null` if it is unknown. */
  const anchored = ({ anchor }: StoredEvent): StoredEvent[] | null => {
    const { uuid, userId } = anchor;
    if (uuid && entryIds.has(uuid)) {
      return listOf(afterEntry, uuid);
    }
    return userId && userIds.has(userId) ? listOf(endOfTurn, userId) : null;
  };
  if (
    entries.some((entry) =>
      entry.events.some((event) => event.type === 'conversation.compacted'),
    )
  ) {
    // The transcript shows these compactions itself; those before the part
    // that could be read keep their notice.
    stored = stored.filter(
      (item) =>
        item.event.type !== 'notice' ||
        !COMPACTION_NOTICE.test(item.event.text) ||
        anchored(item) === null,
    );
  }
  const newestPlaced = stored.findLastIndex((item) => anchored(item) !== null);
  const startsCompacted =
    entries[0]?.events[0]?.type === 'conversation.compacted';
  // Without a placed event, those up to the newest unknown anchor are from
  // before the compaction.
  const newestCompacted =
    newestPlaced === -1 && startsCompacted
      ? stored.findLastIndex(
          ({ anchor }) => anchor.uuid !== null || anchor.userId !== null,
        )
      : -1;
  // Where the stored event before was placed.
  let previous = first;
  // The turn it belongs to, if known.
  let turnId: string | null = null;
  for (const [index, item] of stored.entries()) {
    const list = anchored(item);
    if (list) {
      list.push(item);
      previous = list;
      turnId = item.anchor.userId;
    } else if (item.event.type === 'prompt.suggestion' && entries.length > 0) {
      // Its turn was compacted away, so the user has answered since:
      // placed at the end it would be offered again.
      continue;
    } else if (
      index < Math.max(newestPlaced, newestCompacted + 1) &&
      !CLOSING_EVENT_TYPES.has(item.event.type)
    ) {
      const { uuid, userId } = item.anchor;
      if (!uuid && !userId && turnId && userIds.has(turnId)) {
        previous = listOf(endOfTurn, turnId);
      }
      previous.push(item);
    } else {
      last.push(item);
    }
  }

  const items: HistoryItem[] = [];
  const addStored = (list: StoredEvent[] | undefined) => {
    for (const item of list ?? []) {
      items.push({ event: item.event, at: item.createdAt.toISOString() });
    }
  };
  addStored(first);
  let turn: string | null = null;
  for (const entry of entries) {
    if (entry.isUserMessage) {
      if (turn) {
        addStored(endOfTurn.get(turn));
      }
      turn = entry.uuid;
    }
    for (const event of entry.events) {
      items.push({ event, at: null });
    }
    addStored(afterEntry.get(entry.uuid));
  }
  if (turn) {
    addStored(endOfTurn.get(turn));
  }
  addStored(last);
  return dequeuedAfterQueued(items);
}

/** IDs of the messages these events leave queued (not dequeued), in order. */
export function openQueuedMessages(
  events: Iterable<SessionEventInput>,
): string[] {
  const open = new Set<string>();
  for (const event of events) {
    if (event.type === 'message.queued') {
      open.add(event.id);
    } else if (event.type === 'message.dequeued') {
      open.delete(event.id);
    }
  }
  return [...open];
}

/**
 * Moves each `message.dequeued` that was placed before its
 * `message.queued` right after it. Their anchors can put them in the wrong
 * order (the queued one's entry is not in the transcript, e.g. a
 * subagent's message), which would leave the message shown as queued.
 */
function dequeuedAfterQueued(items: HistoryItem[]): HistoryItem[] {
  // Queued messages not placed yet.
  const queued = new Set(
    items.flatMap(({ event }) =>
      event.type === 'message.queued' ? [event.id] : [],
    ),
  );
  const held = new Map<string, HistoryItem[]>();
  const result: HistoryItem[] = [];
  for (const item of items) {
    const { event } = item;
    if (event.type === 'message.dequeued' && queued.has(event.id)) {
      held.set(event.id, [...(held.get(event.id) ?? []), item]);
      continue;
    }
    result.push(item);
    if (event.type === 'message.queued') {
      queued.delete(event.id);
      result.push(...(held.get(event.id) ?? []));
      held.delete(event.id);
    }
  }
  return result;
}
