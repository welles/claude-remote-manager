import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { and, asc, count, eq, ne } from 'drizzle-orm';
import {
  MAX_SECRET_DESCRIPTION_LENGTH,
  MAX_SECRET_VALUE_LENGTH,
  MAX_SECRETS,
  secretNameProblem,
  secretTextToCopy,
  type KeepSessionSecretRequest,
  type SaveSecretRequest,
  type SecretDto,
} from '@claude-remote-manager/shared-types';
import { DATABASE, type AppDatabase } from '../db/database';
import { secrets, sessions, sessionSecrets } from '../db/schema';
import {
  isUuid,
  optionalString,
  requireObject,
  requireString,
} from '../common/validation';
import { SecretCipher } from './secret-cipher';
import { SecretFiles } from './secret-files';
import {
  maskedStrings,
  NO_MASKING,
  secretMasker,
  type SecretMasker,
} from './secret-masker';
import { SessionOwnSecrets } from './session-own-secrets';

/** Nest token of the {@link SecretCipher}. */
export const SECRET_CIPHER = Symbol('SECRET_CIPHER');

type SecretRow = typeof secrets.$inferSelect;

/** What Claude sees of a secret (`list_secrets`): never its value. */
export interface SecretSummary {
  name: string;
  description: string | null;
}

/** A secret to delete and the archived sessions that received it. */
export interface SecretRemovalPlan {
  id: string;
  /** When the secret was last changed (ms). */
  updatedAt: number;
  sessionIds: string[];
}

/**
 * Secrets: CRUD for the UI (values never leave the server), what sessions
 * received (grants), the values for `read_secret`, the secrets of single
 * sessions (`own`), and masking of the values a session received or has of
 * its own in its events.
 */
@Injectable()
export class SecretsService {
  /** Secrets that belong to one session only. */
  readonly own: SessionOwnSecrets;
  /** Maskers by session, valid while the grants and values are unchanged. */
  private readonly maskers = new Map<
    string,
    { key: string; masker: SecretMasker }
  >();

  constructor(
    @Inject(DATABASE) private readonly db: AppDatabase,
    @Inject(SECRET_CIPHER) private readonly cipher: SecretCipher,
    @Optional() private readonly files?: SecretFiles,
  ) {
    this.own = new SessionOwnSecrets(db, cipher, files);
  }

  list(): SecretDto[] {
    return this.db
      .select()
      .from(secrets)
      .orderBy(asc(secrets.name))
      .all()
      .map((row) => this.toDto(row));
  }

  get(id: string): SecretDto {
    return this.toDto(this.requireRow(id));
  }

  /** Names and descriptions, by name (for Claude). */
  summaries(): SecretSummary[] {
    return this.db
      .select({ name: secrets.name, description: secrets.description })
      .from(secrets)
      .orderBy(asc(secrets.name))
      .all();
  }

  /** The secret with that ID, if any. */
  byId(id: string): SecretRow | undefined {
    return this.db.select().from(secrets).where(eq(secrets.id, id)).get();
  }

  /** The secret of that name, if any. */
  byName(name: string): SecretRow | undefined {
    return this.db.select().from(secrets).where(eq(secrets.name, name)).get();
  }

  create(request: SaveSecretRequest): SecretDto {
    const { name, description, value } = this.parse(request, null);
    if (value === undefined) {
      throw new BadRequestException('value must be a string');
    }
    const existing = this.db.select({ n: count() }).from(secrets).get()?.n ?? 0;
    if (existing >= MAX_SECRETS) {
      throw new BadRequestException(`At most ${MAX_SECRETS} secrets`);
    }
    const id = randomUUID();
    const now = new Date();
    this.db
      .insert(secrets)
      .values({
        id,
        name,
        description,
        encrypted: this.cipher.encrypt(value, id),
        length: value.length,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return this.get(id);
  }

  /** Name and description replaced; the value only when given. */
  update(id: string, request: SaveSecretRequest): SecretDto {
    this.requireRow(id);
    const { name, description, value } = this.parse(request, id);
    this.db
      .update(secrets)
      .set({
        name,
        description,
        ...(value === undefined
          ? {}
          : {
              encrypted: this.cipher.encrypt(value, id),
              length: value.length,
            }),
        updatedAt: new Date(),
      })
      .where(eq(secrets.id, id))
      .run();
    this.maskers.clear();
    return this.get(id);
  }

  /**
   * What deleting a secret needs first: its value removed from the history
   * of these sessions (all archived), where only the stored secret hides
   * it. 409 while a session that is not archived received it.
   */
  planRemoval(id: string): SecretRemovalPlan {
    const row = this.requireRow(id);
    const users = this.sessionsOf(id);
    const active = users.filter((session) => !session.archived);
    if (active.length > 0) {
      const names = active
        .map((session) => `"${session.title ?? session.id}"`)
        .join(', ');
      throw new ConflictException(
        `The secret was given to ${active.length === 1 ? 'the session' : 'the sessions'} ${names}; archive or delete ${active.length === 1 ? 'it' : 'them'} first`,
      );
    }
    return {
      id,
      updatedAt: row.updatedAt.getTime(),
      sessionIds: users.map((session) => session.id),
    };
  }

  /**
   * Deletes a secret whose value was removed from the sessions of the plan;
   * 409 if another session received it or its value changed meanwhile.
   */
  remove(plan: SecretRemovalPlan): void {
    const now = this.planRemoval(plan.id);
    if (
      now.updatedAt !== plan.updatedAt ||
      now.sessionIds.some((id) => !plan.sessionIds.includes(id))
    ) {
      throw new ConflictException(
        'The secret changed or was used meanwhile; try again',
      );
    }
    this.db.transaction((tx) => {
      tx.delete(sessionSecrets)
        .where(eq(sessionSecrets.secretId, plan.id))
        .run();
      tx.delete(secrets).where(eq(secrets.id, plan.id)).run();
    });
    this.maskers.clear();
  }

  /** Stores the value of a session's own secret as an app-wide one too. */
  keepOwn(
    sessionId: string,
    id: string,
    request: KeepSessionSecretRequest,
  ): void {
    const row = this.own.require(sessionId, id);
    const { name, description } = requireObject(request);
    if (row.keptSecretId) {
      throw new ConflictException('It is an app-wide secret already');
    }
    if (row.binary) {
      throw new BadRequestException(
        'App-wide secrets are text; download the file instead',
      );
    }
    this.db.transaction(() => {
      const kept = this.create({
        name: name as string,
        description: description as string | null | undefined,
        value: secretTextToCopy(this.own.text(row)),
      });
      this.own.kept(id, kept.id);
    });
  }

  /** The plain value of a secret. */
  value(row: SecretRow): string {
    try {
      return this.cipher.decrypt(row.encrypted, row.id);
    } catch (error) {
      throw new Error(
        `The secret ${row.name} could not be decrypted (was the key of the secrets changed?): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Gives a secret to a session: records the grant (masked in its events
   * from now on, before the value can show up there) and writes the value
   * into the session's file of that secret. Returns the file's path.
   */
  async provide(
    sessionId: string,
    row: SecretRow,
    forSession: boolean,
  ): Promise<string> {
    if (!this.files) {
      throw new Error('Secrets cannot be given to sessions on this server');
    }
    const value = this.value(row);
    this.grant(sessionId, row.id, forSession);
    return this.files.write(sessionId, row.name, value);
  }

  /** Whether the user allowed the secret for the rest of the session. */
  allowedForSession(sessionId: string, secretId: string): boolean {
    return (
      this.db
        .select({ forSession: sessionSecrets.forSession })
        .from(sessionSecrets)
        .where(
          and(
            eq(sessionSecrets.sessionId, sessionId),
            eq(sessionSecrets.secretId, secretId),
          ),
        )
        .get()?.forSession ?? false
    );
  }

  /**
   * Records that a session received a secret (masked in its events from
   * now on); `forSession` once set stays.
   */
  grant(sessionId: string, secretId: string, forSession: boolean): void {
    const now = new Date();
    this.db
      .insert(sessionSecrets)
      .values({ sessionId, secretId, forSession, grantedAt: now })
      .onConflictDoUpdate({
        target: [sessionSecrets.sessionId, sessionSecrets.secretId],
        set: forSession
          ? { forSession: true, grantedAt: now }
          : { grantedAt: now },
      })
      .run();
    this.maskers.delete(sessionId);
  }

  /**
   * Masks the current values of the secrets a session received, and all
   * values of its own, in what the app stores and shows (its events).
   */
  masker(sessionId: string): SecretMasker {
    const rows = this.db
      .select({ id: secrets.id, updatedAt: secrets.updatedAt })
      .from(sessionSecrets)
      .innerJoin(secrets, eq(secrets.id, sessionSecrets.secretId))
      .where(eq(sessionSecrets.sessionId, sessionId))
      .orderBy(asc(secrets.id))
      .all();
    const own = this.own.ids(sessionId);
    if (rows.length === 0 && own.length === 0) {
      this.maskers.delete(sessionId);
      return NO_MASKING;
    }
    const key = [
      ...rows.map((row) => `${row.id}:${row.updatedAt.getTime()}`),
      ...own,
    ].join(',');
    const cached = this.maskers.get(sessionId);
    if (cached?.key === key) {
      return cached.masker;
    }
    const masker = secretMasker(this.stringsToMask(sessionId));
    this.maskers.set(sessionId, { key, masker });
    return masker;
  }

  /**
   * Like {@link masker}, for rewriting what is stored of a session: also
   * finds values inside JSON kept as a string (Codex's tool arguments),
   * where quotes, backslashes and line breaks are escaped, up to twice, and
   * the UTF-8 bytes of values in files read as Latin-1.
   */
  scrubber(sessionId: string): SecretMasker {
    const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
    return secretMasker(
      this.stringsToMask(sessionId).flatMap((text) => [
        text,
        escaped(text),
        escaped(escaped(text)),
        Buffer.from(text, 'utf8').toString('latin1'),
      ]),
    );
  }

  private stringsToMask(sessionId: string): string[] {
    const values = this.db
      .select()
      .from(sessionSecrets)
      .innerJoin(secrets, eq(secrets.id, sessionSecrets.secretId))
      .where(eq(sessionSecrets.sessionId, sessionId))
      .all()
      .map((row) => ({
        kind: 'variable' as const,
        value: this.value(row.secrets),
      }));
    return maskedStrings([...values, ...this.own.maskedValues(sessionId)]);
  }

  private parse(
    request: SaveSecretRequest,
    id: string | null,
  ): { name: string; description: string | null; value: string | undefined } {
    const body = requireObject(request);
    const name = requireString(body, 'name', { maxLength: 200 }).trim();
    const problem = secretNameProblem(name);
    if (problem) {
      throw new BadRequestException(`${name || 'The name'}: ${problem}`);
    }
    const description =
      optionalString(body, 'description', {
        maxLength: MAX_SECRET_DESCRIPTION_LENGTH,
      })?.trim() || null;
    const value = optionalString(body, 'value', {
      maxLength: MAX_SECRET_VALUE_LENGTH,
    });
    if (value !== undefined && value.length === 0) {
      throw new BadRequestException('value must not be empty');
    }
    const conflict = this.db
      .select({ id: secrets.id })
      .from(secrets)
      .where(
        id
          ? and(eq(secrets.name, name), ne(secrets.id, id))
          : eq(secrets.name, name),
      )
      .get();
    if (conflict) {
      throw new ConflictException(`A secret named ${name} exists`);
    }
    return { name, description, value };
  }

  private requireRow(id: string): SecretRow {
    const row = isUuid(id)
      ? this.db.select().from(secrets).where(eq(secrets.id, id)).get()
      : undefined;
    if (!row) {
      throw new NotFoundException(`Secret ${id} not found`);
    }
    return row;
  }

  private sessionsOf(id: string): SecretDto['sessions'] {
    return this.db
      .select({
        id: sessions.id,
        title: sessions.title,
        archivedAt: sessions.archivedAt,
      })
      .from(sessionSecrets)
      .innerJoin(sessions, eq(sessions.id, sessionSecrets.sessionId))
      .where(eq(sessionSecrets.secretId, id))
      .orderBy(asc(sessions.createdAt))
      .all()
      .map((row) => ({
        id: row.id,
        title: row.title,
        archived: row.archivedAt !== null,
      }));
  }

  private toDto(row: SecretRow): SecretDto {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      length: row.length,
      sessions: this.sessionsOf(row.id),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
