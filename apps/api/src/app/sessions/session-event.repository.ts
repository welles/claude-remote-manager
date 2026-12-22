import { Inject, Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import type { SessionEventInput } from '@claude-remote-manager/shared-types';
import { DATABASE, type AppDatabase } from '../db/database';
import { sessionEvents } from '../db/schema';

/**
 * Event types the app produces itself, i.e. that are not in the Claude Code
 * transcript. They are stored; conversation events (user and assistant
 * text, tool calls and results) are rebuilt from the transcript, and status
 * changes and text deltas are live-only. Diffs of file changes are stored:
 * the transcript as the Agent SDK returns it lacks Claude Code's structured
 * tool results.
 */
export const STORED_EVENT_TYPES: ReadonlySet<SessionEventInput['type']> =
  new Set([
    'tool.diff',
    'tool.by_app',
    'file.shown',
    'secret.handed_over',
    'commits.added',
    'permission.request',
    'permission.resolved',
    'permission.denied',
    'message.queued',
    'message.dequeued',
    'settings.changed',
    'turn.result',
    'context.usage',
    'prompt.suggestion',
    'notice',
    'error',
    'prepare.progress',
    'setup.output',
    'setup.result',
    'review.started',
    'review.finished',
    'review.switched',
  ]);

/** Where an event happened relative to the transcript. */
export interface EventAnchor {
  /** Last transcript entry (message UUID) before the event. */
  uuid: string | null;
  /** User message of the turn the event belongs to. */
  userId: string | null;
}

export interface StoredEvent {
  event: SessionEventInput;
  anchor: EventAnchor;
  createdAt: Date;
}

@Injectable()
export class SessionEventRepository {
  constructor(@Inject(DATABASE) private readonly db: AppDatabase) {}

  add(
    sessionId: string,
    event: SessionEventInput,
    anchor: EventAnchor,
    createdAt = new Date(),
  ): void {
    this.db
      .insert(sessionEvents)
      .values({
        sessionId,
        type: event.type,
        payload: JSON.stringify(event),
        anchorUuid: anchor.uuid,
        anchorUserId: anchor.userId,
        createdAt,
      })
      .run();
  }

  /** Replaces a session's stored events by what `change` returns. */
  rewrite(
    sessionId: string,
    change: (event: SessionEventInput) => SessionEventInput,
  ): void {
    this.db.transaction((tx) => {
      const rows = tx
        .select({ id: sessionEvents.id, payload: sessionEvents.payload })
        .from(sessionEvents)
        .where(eq(sessionEvents.sessionId, sessionId))
        .all();
      for (const row of rows) {
        const payload = JSON.stringify(
          change(JSON.parse(row.payload) as SessionEventInput),
        );
        if (payload !== row.payload) {
          tx.update(sessionEvents)
            .set({ payload })
            .where(eq(sessionEvents.id, row.id))
            .run();
        }
      }
    });
  }

  /** Stored events of a session in the order they happened. */
  list(sessionId: string): StoredEvent[] {
    return this.db
      .select()
      .from(sessionEvents)
      .where(eq(sessionEvents.sessionId, sessionId))
      .orderBy(asc(sessionEvents.id))
      .all()
      .map((row) => ({
        event: JSON.parse(row.payload) as SessionEventInput,
        anchor: { uuid: row.anchorUuid, userId: row.anchorUserId },
        createdAt: row.createdAt,
      }));
  }
}
