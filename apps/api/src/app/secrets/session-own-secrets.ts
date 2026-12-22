import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, eq, isNull } from 'drizzle-orm';
import type {
  SessionSecretDto,
  SessionSecretOrigin,
  SessionSecretValue,
} from '@claude-remote-manager/shared-types';
import type { AppDatabase } from '../db/database';
import { secrets, sessionOwnSecrets } from '../db/schema';
import type { SecretCipher } from './secret-cipher';
import type { SecretFiles } from './secret-files';

/** Values one session can have, replaced and removed ones included. */
export const MAX_SESSION_SECRETS = 200;

/** Line length of Base64 as `base64` prints it (see `maskedValues`). */
const BASE64_LINE = /.{1,76}/g;

export type SessionOwnSecretRow = typeof sessionOwnSecrets.$inferSelect;

export interface NewSessionSecret {
  name: string;
  description: string | null;
  origin: SessionSecretOrigin;
  /** Text, or the bytes of content that is not text. */
  value: string | Buffer;
  fileName?: string | null;
}

/**
 * The secrets of single sessions (part of `SecretsService`): stored
 * encrypted like the app-wide ones, usable by that session only, and lost
 * with it. Replaced and removed values stay (encrypted) until the session
 * is deleted, only to mask them in its history.
 */
export class SessionOwnSecrets {
  constructor(
    private readonly db: AppDatabase,
    private readonly cipher: SecretCipher,
    private readonly files: SecretFiles | undefined,
  ) {}

  /** The usable secrets of a session, oldest first. */
  list(sessionId: string): SessionSecretDto[] {
    return this.db
      .select({ row: sessionOwnSecrets, keptAs: secrets.name })
      .from(sessionOwnSecrets)
      .leftJoin(secrets, eq(secrets.id, sessionOwnSecrets.keptSecretId))
      .where(this.usable(sessionId))
      .orderBy(asc(sessionOwnSecrets.createdAt), asc(sessionOwnSecrets.name))
      .all()
      .map(({ row, keptAs }) => toDto(row, keptAs));
  }

  /** Those that exist nowhere else: lost when the session's are removed. */
  atRisk(sessionId: string): SessionSecretDto[] {
    return this.list(sessionId).filter((secret) => secret.keptAs === null);
  }

  byName(sessionId: string, name: string): SessionOwnSecretRow | undefined {
    return this.db
      .select()
      .from(sessionOwnSecrets)
      .where(and(this.usable(sessionId), eq(sessionOwnSecrets.name, name)))
      .get();
  }

  /** The usable secret with that ID; 404 without. */
  require(sessionId: string, id: string): SessionOwnSecretRow {
    const row = this.db
      .select()
      .from(sessionOwnSecrets)
      .where(and(this.usable(sessionId), eq(sessionOwnSecrets.id, id)))
      .get();
    if (!row) {
      throw new NotFoundException(
        'The session has no such secret (any more): it was replaced or removed',
      );
    }
    return row;
  }

  /** Why the session can have no further value; `null` if it can. */
  limitProblem(sessionId: string): string | null {
    const stored =
      this.db
        .select({ n: count() })
        .from(sessionOwnSecrets)
        .where(eq(sessionOwnSecrets.sessionId, sessionId))
        .get()?.n ?? 0;
    return stored >= MAX_SESSION_SECRETS
      ? `At most ${MAX_SESSION_SECRETS} secret values per session, replaced ones included`
      : null;
  }

  /** Stores a value; one of the same name is replaced. */
  store(sessionId: string, secret: NewSessionSecret): SessionSecretDto {
    const limit = this.limitProblem(sessionId);
    if (limit) {
      throw new BadRequestException(limit);
    }
    const id = randomUUID();
    const now = new Date();
    const binary = typeof secret.value !== 'string';
    const text =
      typeof secret.value === 'string'
        ? secret.value
        : secret.value.toString('base64');
    const encrypted = this.cipher.encrypt(text, id);
    const row = this.db.transaction((tx) => {
      tx.update(sessionOwnSecrets)
        .set({ supersededAt: now })
        .where(
          and(this.usable(sessionId), eq(sessionOwnSecrets.name, secret.name)),
        )
        .run();
      return tx
        .insert(sessionOwnSecrets)
        .values({
          id,
          sessionId,
          name: secret.name,
          description: secret.description,
          origin: secret.origin,
          fileName: secret.fileName ?? null,
          encrypted,
          binary,
          length: secret.value.length,
          createdAt: now,
        })
        .returning()
        .get();
    });
    return toDto(row, null);
  }

  /** The plain text; for binary content its Base64. */
  text(row: SessionOwnSecretRow): string {
    return this.cipher.decrypt(row.encrypted, row.id);
  }

  /** Writes a secret into a file of the session's process; its path. */
  async provide(row: SessionOwnSecretRow): Promise<string> {
    if (!this.files) {
      throw new Error('Secrets cannot be given to sessions on this server');
    }
    const text = this.text(row);
    return this.files.write(
      row.sessionId,
      row.name,
      row.binary ? Buffer.from(text, 'base64') : text,
    );
  }

  /**
   * The value of a secret the agent handed over, for the user; the first
   * time is recorded. Values the user entered are never given out.
   */
  retrieve(sessionId: string, id: string): SessionSecretValue {
    const row = this.require(sessionId, id);
    if (row.origin !== 'agent') {
      throw new ForbiddenException('Values you entered are not shown again');
    }
    const value = this.text(row);
    if (!row.retrievedAt) {
      this.db
        .update(sessionOwnSecrets)
        .set({ retrievedAt: new Date() })
        .where(eq(sessionOwnSecrets.id, id))
        .run();
    }
    return { value, encoding: row.binary ? 'base64' : 'utf8' };
  }

  /** Records that the value is an app-wide secret now, too. */
  kept(id: string, secretId: string): void {
    this.db
      .update(sessionOwnSecrets)
      .set({ keptSecretId: secretId })
      .where(eq(sessionOwnSecrets.id, id))
      .run();
  }

  /** Makes the session's secrets unusable for good; returns their names. */
  removeAll(sessionId: string): string[] {
    return this.db
      .update(sessionOwnSecrets)
      .set({ removedAt: new Date() })
      .where(this.usable(sessionId))
      .returning({ name: sessionOwnSecrets.name })
      .all()
      .map((row) => row.name);
  }

  /** IDs of all values the session ever had (a value never changes). */
  ids(sessionId: string): string[] {
    return this.db
      .select({ id: sessionOwnSecrets.id })
      .from(sessionOwnSecrets)
      .where(eq(sessionOwnSecrets.sessionId, sessionId))
      .orderBy(asc(sessionOwnSecrets.id))
      .all()
      .map((row) => row.id);
  }

  /**
   * What to mask in the session's history: all values it ever had. Binary
   * content as Base64 in the lines `base64` prints; they also match its
   * output without line breaks, except a short last line, which is masked
   * together with the one before. (Not all of it as one line: streamed text
   * is held back by the longest one.)
   */
  maskedValues(
    sessionId: string,
  ): { kind: 'variable' | 'file' | 'content'; value: string }[] {
    return this.db
      .select()
      .from(sessionOwnSecrets)
      .where(eq(sessionOwnSecrets.sessionId, sessionId))
      .all()
      .flatMap(
        (row): { kind: 'variable' | 'file' | 'content'; value: string }[] => {
          const value = this.text(row);
          if (!row.binary) {
            const kind = row.origin === 'agent' ? 'content' : 'variable';
            return [{ kind, value }];
          }
          const lines = value.match(BASE64_LINE) ?? [];
          return [
            { kind: 'file' as const, value: lines.join('\n') },
            { kind: 'variable' as const, value: lines.slice(-2).join('') },
          ];
        },
      );
  }

  private usable(sessionId: string) {
    return and(
      eq(sessionOwnSecrets.sessionId, sessionId),
      isNull(sessionOwnSecrets.supersededAt),
      isNull(sessionOwnSecrets.removedAt),
    );
  }
}

function toDto(
  row: SessionOwnSecretRow,
  keptAs: string | null,
): SessionSecretDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    origin: row.origin,
    fileName: row.fileName,
    binary: row.binary,
    length: row.length,
    createdAt: row.createdAt.toISOString(),
    retrievedAt: row.retrievedAt?.toISOString() ?? null,
    keptAs,
  };
}
