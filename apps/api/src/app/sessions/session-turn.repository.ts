import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { DATABASE, type AppDatabase } from '../db/database';
import { sessionTurns } from '../db/schema';

/**
 * A comment this long after a turn ended still counts as written during it
 * (GitHub's clock and ours may differ a little, and GitHub may record a
 * comment Claude posted at the very end of a turn a moment later).
 */
export const TURN_GRACE_MS = 30_000;

/** When the turns of sessions ran (see the table). */
@Injectable()
export class SessionTurnRepository {
  constructor(@Inject(DATABASE) private readonly db: AppDatabase) {}

  /** A turn of the session starts (nothing if one is open already). */
  start(sessionId: string, at = new Date()): void {
    const open = this.db
      .select({ id: sessionTurns.id })
      .from(sessionTurns)
      .where(
        and(
          eq(sessionTurns.sessionId, sessionId),
          isNull(sessionTurns.endedAt),
        ),
      )
      .get();
    if (!open) {
      this.db.insert(sessionTurns).values({ sessionId, startedAt: at }).run();
    }
  }

  /** The session's open turn ends. */
  end(sessionId: string, at = new Date()): void {
    this.db
      .update(sessionTurns)
      .set({ endedAt: at })
      .where(
        and(
          eq(sessionTurns.sessionId, sessionId),
          isNull(sessionTurns.endedAt),
        ),
      )
      .run();
  }

  /** After a restart no turn runs any more. */
  endAll(at = new Date()): void {
    this.db
      .update(sessionTurns)
      .set({ endedAt: at })
      .where(isNull(sessionTurns.endedAt))
      .run();
  }

  /**
   * Whether a turn of the session ran at `at` (open turns run until now;
   * ended ones until {@link TURN_GRACE_MS} after their end).
   */
  during(sessionId: string, at: Date): boolean {
    return (
      this.db
        .select({ id: sessionTurns.id })
        .from(sessionTurns)
        .where(
          and(
            eq(sessionTurns.sessionId, sessionId),
            lte(sessionTurns.startedAt, at),
            or(
              isNull(sessionTurns.endedAt),
              gte(sessionTurns.endedAt, new Date(at.getTime() - TURN_GRACE_MS)),
            ),
          ),
        )
        .get() !== undefined
    );
  }
}
