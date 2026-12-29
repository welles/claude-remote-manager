import type {
  RemoteConnection,
  RemoteEventMessage,
  RemoteHistoryMessage,
  RemoteSessionDto,
  RemoteStateMessage,
  SessionEvent,
} from '@claude-remote-manager/shared-types';
import {
  isRecord,
  remoteRecord,
  type JsonObject,
  type RemoteControlClient,
  type RemoteRecord,
} from './remote-control-client';
import { RemoteControlError } from './remote-control-error';
import {
  RemoteEventTranslator,
  type TranslatedRemoteEvent,
} from './remote-event-translator';
import { remoteSessionDto } from './remote-session-row';

export type RemoteFrame =
  | RemoteHistoryMessage
  | RemoteEventMessage
  | RemoteStateMessage;

/** Delays between attempts to connect again, in ms; the last one repeats. */
const RECONNECT_DELAYS = [1000, 2000, 5000, 15_000, 30_000];
/** Refusals in a row after which the app stops trying. */
const MAX_REFUSALS = 3;
/** A connection that lasted this long worked: the delays start again. */
const STABLE_MS = 30_000;
/** A list read up to this long after an event may not know of it yet. */
const EVENT_STATUS_MS = 5000;
/** Room for the events of one record in the numbering of the events. */
const EVENTS_PER_RECORD = 1000;

/** Session events of records in their order (oldest first). */
export function translateRecords(
  records: RemoteRecord[],
  translator = new RemoteEventTranslator(),
  each: (translated: TranslatedRemoteEvent) => void = () => undefined,
): SessionEvent[] {
  return records.flatMap((record) => {
    const translated = translator.translate(record.payload);
    each(translated);
    return translated.events.map(
      (event, index) =>
        ({
          ...event,
          seq: record.sequence * EVENTS_PER_RECORD + index,
          at: record.createdAt,
        }) as SessionEvent,
    );
  });
}

/**
 * A remote session someone looks at: its latest history and one connection
 * to its live events for all clients. Kept in memory only, until nobody
 * looks at it any more.
 */
export class RemoteSession {
  private readonly listeners = new Set<(frame: RemoteFrame) => void>();
  private readonly abort = new AbortController();
  private translator = new RemoteEventTranslator();
  private events: SessionEvent[] = [];
  private before: string | null = null;
  /** The newest record the events contain. */
  private sequence = 0;
  /** When an event last told the status. */
  private statusAt = 0;
  /** When the stream last described the session itself. */
  private describedAt = 0;
  private connection: RemoteConnection = 'reconnecting';
  private message: string | null = null;

  constructor(
    private readonly client: Pick<RemoteControlClient, 'events' | 'stream'>,
    private readonly accountId: string,
    private readonly id: string,
    /** The session as the API describes it. */
    private row: JsonObject,
    private readonly delays = RECONNECT_DELAYS,
  ) {}

  /** Reads the history, then follows the session in the background. */
  async start(): Promise<void> {
    await this.load();
    void this.follow();
  }

  get watched(): boolean {
    return this.listeners.size > 0;
  }

  /** It no longer follows the session (refused for good, or closed). */
  get ended(): boolean {
    return this.connection === 'ended';
  }

  /** Sends the history, then every change; returns how to stop that. */
  subscribe(listener: (frame: RemoteFrame) => void): () => void {
    listener(this.history());
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The session as a list requested at `readAt` describes it. */
  update(row: JsonObject, readAt: number): void {
    if (readAt <= this.describedAt) {
      return; // the stream was faster
    }
    const fresh = { ...row };
    if (readAt < this.statusAt + EVENT_STATUS_MS) {
      fresh['worker_status'] = this.row['worker_status'];
      fresh['external_metadata'] = {
        ...metadataOf(row),
        pending_action: metadataOf(this.row)['pending_action'],
      };
    }
    this.change(fresh);
  }

  /** A list requested at `readAt` no longer has it (e.g. archived). */
  gone(readAt: number): void {
    this.update({ ...this.row, connection_status: 'disconnected' }, readAt);
  }

  close(message: string | null = null): void {
    this.abort.abort();
    this.setConnection('ended', message);
    this.listeners.clear();
  }

  private get dto(): RemoteSessionDto {
    const dto = remoteSessionDto(this.accountId, this.row);
    if (!dto) {
      throw new Error('A remote session without ID');
    }
    return dto;
  }

  private history(): RemoteHistoryMessage {
    return {
      type: 'remote.history',
      accountId: this.accountId,
      sessionId: this.id,
      session: this.dto,
      connection: this.connection,
      events: this.events,
      before: this.before,
    };
  }

  private async load(): Promise<void> {
    const page = await this.client.events(this.accountId, this.id);
    const records = page.records.sort((a, b) => a.sequence - b.sequence);
    this.translator = new RemoteEventTranslator();
    this.events = translateRecords(records, this.translator);
    this.before = page.next;
    this.sequence = records.at(-1)?.sequence ?? 0;
  }

  private async follow(): Promise<void> {
    let failures = 0;
    let refusals = 0;
    while (!this.abort.signal.aborted) {
      const startedAt = Date.now();
      let problem = 'The connection to the session was interrupted.';
      try {
        const frames = this.client.stream(
          this.accountId,
          this.id,
          this.sequence,
          this.abort.signal,
        );
        for await (const { event, data } of frames) {
          if (this.abort.signal.aborted) {
            return;
          }
          refusals = 0;
          this.setConnection('live', null);
          if (event && data) {
            await this.frame(event, data);
          }
        }
      } catch (error) {
        if (error instanceof RemoteControlError) {
          problem = error.message;
          refusals = error.problem === 'unreachable' ? 0 : refusals + 1;
        }
      }
      if (this.abort.signal.aborted) {
        return;
      }
      if (refusals >= MAX_REFUSALS) {
        this.setConnection('ended', problem);
        return;
      }
      this.setConnection('reconnecting', problem);
      if (Date.now() - startedAt >= STABLE_MS) {
        failures = 0;
      }
      await this.pause(this.delays[Math.min(failures, this.delays.length - 1)]);
      failures++;
    }
  }

  private async frame(event: string, data: string): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    switch (event) {
      case 'client_event': {
        const record = remoteRecord(value);
        if (record && record.sequence > this.sequence) {
          this.sequence = record.sequence;
          this.emit(record);
        }
        return;
      }
      case 'ephemeral_event':
        // Text while it is written: not part of the history.
        if (
          isRecord(value) &&
          isRecord(value['payload']) &&
          value['payload']['type'] === 'stream_event'
        ) {
          this.emit(
            {
              sequence: this.sequence,
              createdAt: null,
              source: null,
              payload: value['payload'],
            },
            false,
          );
        }
        return;
      case 'session_update':
        if (isRecord(value)) {
          this.describedAt = Date.now();
          this.change({
            ...this.row,
            ...value,
            id: this.id,
            external_metadata: {
              ...metadataOf(this.row),
              ...metadataOf(value),
            },
          });
        }
        return;
      case 'catch_up_truncated':
        // Events were lost: start again from the current history.
        await this.load();
        this.publish(this.history());
        return;
    }
  }

  private emit(record: RemoteRecord, keep = true): void {
    const events = translateRecords([record], this.translator, (translated) =>
      this.status(translated),
    );
    for (const event of events) {
      if (keep) {
        this.events.push(event);
      }
      this.publish({
        type: 'remote.event',
        accountId: this.accountId,
        sessionId: this.id,
        event,
      });
    }
  }

  /** What an event says about the session's state, before the list does. */
  private status({ status, action }: TranslatedRemoteEvent): void {
    if (!status) {
      return;
    }
    this.statusAt = Date.now();
    this.change({
      ...this.row,
      worker_status: status,
      external_metadata: {
        ...metadataOf(this.row),
        pending_action: action
          ? {
              action_description: action.description,
              display_tool_name: action.tool,
            }
          : null,
      },
    });
  }

  private change(row: JsonObject): void {
    const previous = JSON.stringify(this.dto);
    this.row = row;
    if (JSON.stringify(this.dto) !== previous) {
      this.publishState();
    }
  }

  private setConnection(
    connection: RemoteConnection,
    message: string | null,
  ): void {
    if (this.connection !== connection || this.message !== message) {
      this.connection = connection;
      this.message = message;
      this.publishState();
    }
  }

  private publishState(): void {
    this.publish({
      type: 'remote.state',
      accountId: this.accountId,
      sessionId: this.id,
      session: this.dto,
      connection: this.connection,
      message: this.message,
    });
  }

  private publish(frame: RemoteFrame): void {
    for (const listener of this.listeners) {
      listener(frame);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.abort.signal.addEventListener('abort', done);
    });
  }
}

function metadataOf(row: JsonObject): JsonObject {
  const metadata = row['external_metadata'];
  return isRecord(metadata) ? metadata : {};
}
