import { eq } from 'drizzle-orm';
import { openDatabase, type AppDatabase } from '../db/database';
import { sessionTurns, sessions } from '../db/schema';
import { SessionRepository } from './session.repository';
import {
  SessionTurnRepository,
  TURN_GRACE_MS,
} from './session-turn.repository';
import { newSessionRecord, plainDirectory } from './testing/records';

const at = (seconds: number) =>
  new Date(Date.parse('2026-01-01T10:00:00Z') + seconds * 1000);

describe('SessionTurnRepository', () => {
  let db: AppDatabase;
  let turns: SessionTurnRepository;

  beforeEach(() => {
    db = openDatabase(':memory:');
    turns = new SessionTurnRepository(db);
    const records = new SessionRepository(db);
    for (const id of ['one', 'two']) {
      records.create(
        newSessionRecord({ id, directories: [plainDirectory(`/work/${id}`)] }),
      );
    }
  });

  afterEach(() => db.$client.close());

  const rows = (sessionId: string) =>
    db
      .select()
      .from(sessionTurns)
      .where(eq(sessionTurns.sessionId, sessionId))
      .all();

  it('knows when a turn ran, with a grace time after its end', () => {
    turns.start('one', at(0));
    turns.end('one', at(60));
    expect(turns.during('one', at(-1))).toBe(false);
    expect(turns.during('one', at(0))).toBe(true);
    expect(turns.during('one', at(30))).toBe(true);
    expect(turns.during('one', at(60))).toBe(true);
    expect(turns.during('one', at(60 + TURN_GRACE_MS / 1000))).toBe(true);
    expect(turns.during('one', at(61 + TURN_GRACE_MS / 1000))).toBe(false);
    // Only the session's own turns.
    expect(turns.during('two', at(30))).toBe(false);
  });

  it('counts an open turn until now and later', () => {
    turns.start('one', at(0));
    expect(turns.during('one', at(3600))).toBe(true);
    expect(turns.during('one', at(-1))).toBe(false);
  });

  it('keeps one open turn per session', () => {
    turns.start('one', at(0));
    turns.start('one', at(10));
    expect(rows('one')).toEqual([
      expect.objectContaining({ startedAt: at(0), endedAt: null }),
    ]);
    turns.end('one', at(20));
    // Ending again changes nothing.
    turns.end('one', at(30));
    turns.start('one', at(100));
    expect(rows('one')).toEqual([
      expect.objectContaining({ startedAt: at(0), endedAt: at(20) }),
      expect.objectContaining({ startedAt: at(100), endedAt: null }),
    ]);
    // Between the turns (past the grace time) none ran.
    expect(turns.during('one', at(80))).toBe(false);
    expect(turns.during('one', at(100))).toBe(true);
  });

  it('ends every open turn (after a restart)', () => {
    turns.start('one', at(0));
    turns.start('two', at(5));
    turns.end('two', at(10));
    turns.endAll(at(50));
    expect(rows('one')[0].endedAt).toEqual(at(50));
    expect(rows('two')[0].endedAt).toEqual(at(10));
    expect(turns.during('one', at(50 + TURN_GRACE_MS / 1000 + 1))).toBe(false);
  });

  it('goes with its session', () => {
    turns.start('one', at(0));
    db.delete(sessions).where(eq(sessions.id, 'one')).run();
    expect(rows('one')).toEqual([]);
  });
});
