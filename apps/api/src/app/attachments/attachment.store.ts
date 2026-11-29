import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt } from 'drizzle-orm';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  type AttachmentDto,
  type AttachmentKind,
  type ImageAttachmentType,
} from '@claude-remote-manager/shared-types';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DATABASE, type AppDatabase } from '../db/database';
import { attachments, sessions, type AttachmentRow } from '../db/schema';
import { sniffImageType } from './image-type';

/** Uploads no message took are removed after this long. */
export const UNCLAIMED_TTL_MS = 24 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;
/** A session ID as a path segment. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A media type as the browser gives it: `type/subtype`, nothing else. */
const MEDIA_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const FALLBACK_TYPE = 'application/octet-stream';

/** An image of a message as the engine gets it. */
export interface AgentImage {
  mediaType: ImageAttachmentType;
  /** Base64. */
  data: string;
}

/** A file of a message as the engine gets it: a copy it can read. */
export interface AgentFile {
  /** Absolute path of the copy. */
  path: string;
  name: string;
  mediaType: string;
  size: number;
}

const toDto = (row: AttachmentRow): AttachmentDto => ({
  id: row.id,
  name: row.name,
  mediaType: row.mediaType,
  size: row.size,
  kind: row.kind as AttachmentKind,
});

/**
 * Images and files attached to user messages, in the API's own files
 * directory (not readable or writable by sessions). An upload is checked
 * (size; an image's type by its content) and kept unclaimed until a
 * message takes it; it then belongs to that message of that session for
 * good, so the history shows it after reloads. Images go to the engine as
 * image content; a file is copied, when its message goes to the engine,
 * to `<attachmentsDir>/<session>/<message>/<name>`, which the session can
 * read but not change. A session's attachments go when the session is
 * removed (`removeSession`, and the database's cascade); unclaimed uploads
 * after a day.
 */
@Injectable()
export class AttachmentStore implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AttachmentStore.name);
  private readonly dir: string;
  /** Copies of files for the sessions. */
  private readonly sessionsDir: string;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(DATABASE) private readonly db: AppDatabase,
  ) {
    this.dir = join(config.filesDir, 'attachments');
    this.sessionsDir = config.attachmentsDir;
  }

  async onModuleInit(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  /**
   * Stores an upload (not yet part of a message). An image of a type
   * Claude accepts, by its content, and of at most
   * {@link MAX_IMAGE_ATTACHMENT_BYTES} is an image; anything else a file.
   * `declaredType`: the type the browser gave (a file's `X-Media-Type`).
   */
  async create(
    data: Buffer,
    declaredType: string,
    name: string | null,
  ): Promise<AttachmentDto> {
    if (data.length === 0) {
      throw new BadRequestException('The file is empty');
    }
    if (data.length > MAX_FILE_ATTACHMENT_BYTES) {
      throw new BadRequestException(
        `The file is larger than ${MAX_FILE_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      );
    }
    const image =
      data.length <= MAX_IMAGE_ATTACHMENT_BYTES ? sniffImageType(data) : null;
    const kind: AttachmentKind = image ? 'image' : 'file';
    // A file's type is only shown (and named to the engine); it is served
    // as a download whatever it says.
    const mediaType =
      image ?? (MEDIA_TYPE.test(declaredType) ? declaredType : FALLBACK_TYPE);
    const id = randomUUID();
    // The row first: the sweep removes files without a row.
    const row = this.db
      .insert(attachments)
      .values({
        id,
        name: cleanName(name),
        mediaType,
        size: data.length,
        kind,
      })
      .returning()
      .get();
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(this.path(id), data, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      this.db.delete(attachments).where(eq(attachments.id, id)).run();
      throw error;
    }
    return toDto(row);
  }

  /** Checks that uploads exist and no message took them yet. */
  check(ids: string[]): void {
    this.validate(ids);
    if (ids.length === 0) {
      return;
    }
    const free = this.db
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(inArray(attachments.id, ids), isNull(attachments.sessionId)))
      .all();
    if (free.length !== ids.length) {
      throw new BadRequestException(
        'An attachment does not exist or belongs to another message',
      );
    }
  }

  /**
   * Gives uploads to a message. IDs must be unclaimed uploads, or already
   * this message's (a repeated send). Returns them in the given order.
   */
  claim(ids: string[], sessionId: string, messageId: string): AttachmentDto[] {
    this.validate(ids);
    if (ids.length === 0) {
      return [];
    }
    return this.db.transaction((tx) => {
      const rows = tx
        .select()
        .from(attachments)
        .where(inArray(attachments.id, ids))
        .all();
      const byId = new Map(rows.map((row) => [row.id, row]));
      ids.forEach((id, position) => {
        const row = byId.get(id);
        const mine =
          row?.sessionId === sessionId && row.messageId === messageId;
        if (!row || (!mine && row.sessionId !== null)) {
          throw new BadRequestException(
            `Attachment ${id} does not exist or belongs to another message`,
          );
        }
        if (!mine) {
          tx.update(attachments)
            .set({ sessionId, messageId, position })
            .where(and(eq(attachments.id, id), isNull(attachments.sessionId)))
            .run();
        }
      });
      return ids.map((id) => toDto(byId.get(id) as AttachmentRow));
    });
  }

  /** The images of a message, in order. */
  forMessage(sessionId: string, messageId: string): AttachmentDto[] {
    return this.db
      .select()
      .from(attachments)
      .where(
        and(
          eq(attachments.sessionId, sessionId),
          eq(attachments.messageId, messageId),
        ),
      )
      .orderBy(asc(attachments.position))
      .all()
      .map(toDto);
  }

  /** The images of all messages of a session, by message ID. */
  forSession(sessionId: string): Map<string, AttachmentDto[]> {
    const result = new Map<string, AttachmentDto[]>();
    for (const row of this.db
      .select()
      .from(attachments)
      .where(eq(attachments.sessionId, sessionId))
      .orderBy(asc(attachments.messageId), asc(attachments.position))
      .all()) {
      if (row.messageId) {
        result.set(row.messageId, [
          ...(result.get(row.messageId) ?? []),
          toDto(row),
        ]);
      }
    }
    return result;
  }

  /** The images of a message as the engine gets them. */
  async agentImages(
    sessionId: string,
    messageId: string,
  ): Promise<AgentImage[]> {
    const images: AgentImage[] = [];
    for (const attachment of this.forMessage(sessionId, messageId)) {
      if (attachment.kind === 'image') {
        images.push({
          mediaType: attachment.mediaType as ImageAttachmentType,
          data: (await readFile(this.path(attachment.id))).toString('base64'),
        });
      }
    }
    return images;
  }

  /**
   * The files of a message as the engine gets them: copied (once) to
   * `<attachmentsDir>/<session>/<message>/<name>`, readable by the session
   * user but not writable (owned by the API), each under its own name
   * (`name (2).ext` when two have the same).
   */
  async agentFiles(sessionId: string, messageId: string): Promise<AgentFile[]> {
    const files = this.forMessage(sessionId, messageId).filter(
      (attachment) => attachment.kind === 'file',
    );
    if (files.length === 0) {
      return [];
    }
    const dir = join(this.sessionDir(sessionId), messageId);
    await this.readableDir(this.sessionsDir);
    await this.readableDir(this.sessionDir(sessionId));
    await this.readableDir(dir);
    const taken = new Set<string>();
    const result: AgentFile[] = [];
    for (const file of files) {
      const name = uniqueName(file.name ?? 'file', taken);
      const path = join(dir, name);
      const copied = await stat(path).then(
        (stats) => stats.isFile() && stats.size === file.size,
        () => false,
      );
      if (!copied) {
        await rm(path, { force: true, recursive: true });
        await copyFile(this.path(file.id), path);
      }
      await chmod(path, 0o644);
      result.push({ path, name, mediaType: file.mediaType, size: file.size });
    }
    return result;
  }

  /**
   * The directory with the copies of a session's files, created (empty,
   * synchronously: it is part of starting the engine) so that the engine
   * can be given it as one of its directories.
   */
  sessionFiles(sessionId: string): string {
    for (const path of [this.sessionsDir, this.sessionDir(sessionId)]) {
      mkdirSync(path, { recursive: true });
      chmodSync(path, 0o755);
    }
    return this.sessionDir(sessionId);
  }

  /** An image to serve. */
  content(id: string): { path: string; attachment: AttachmentDto } {
    const row = UUID.test(id)
      ? this.db.select().from(attachments).where(eq(attachments.id, id)).get()
      : undefined;
    if (!row) {
      throw new NotFoundException('No such attachment');
    }
    return { path: this.path(id), attachment: toDto(row) };
  }

  /** Removes the attachments of a session (files, copies and rows). */
  async removeSession(sessionId: string): Promise<void> {
    const rows = this.db
      .delete(attachments)
      .where(eq(attachments.sessionId, sessionId))
      .returning()
      .all();
    await Promise.all(
      rows.map((row) => rm(this.path(row.id), { force: true })),
    );
    if (SESSION_ID.test(sessionId)) {
      await rm(this.sessionDir(sessionId), { recursive: true, force: true });
    }
  }

  /**
   * Removes unclaimed uploads older than {@link UNCLAIMED_TTL_MS}, files
   * without a row (their session was removed from the database) and the
   * copies of sessions that no longer exist.
   */
  async sweep(now = Date.now()): Promise<void> {
    try {
      this.db
        .delete(attachments)
        .where(
          and(
            isNull(attachments.sessionId),
            lt(attachments.createdAt, new Date(now - UNCLAIMED_TTL_MS)),
          ),
        )
        .run();
      // Files first: a file listed here has its row already.
      const files = await readdir(this.dir);
      const known = new Set(
        this.db
          .select({ id: attachments.id })
          .from(attachments)
          .all()
          .map((row) => row.id),
      );
      for (const name of files) {
        if (!known.has(name)) {
          await rm(join(this.dir, name), { force: true });
        }
      }
      const copies = await readdir(this.sessionsDir).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') {
            return [] as string[];
          }
          throw error;
        },
      );
      if (copies.length > 0) {
        const existing = new Set(
          this.db
            .select({ id: sessions.id })
            .from(sessions)
            .all()
            .map((row) => row.id),
        );
        for (const name of copies) {
          if (!existing.has(name)) {
            await rm(join(this.sessionsDir, name), {
              recursive: true,
              force: true,
            });
          }
        }
      }
    } catch (error) {
      this.logger.warn(`Cleaning up attachments failed: ${String(error)}`);
    }
  }

  private validate(ids: string[]): void {
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new BadRequestException(
        `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`,
      );
    }
    if (new Set(ids).size !== ids.length || !ids.every((id) => UUID.test(id))) {
      throw new BadRequestException(
        'attachmentIds must be distinct upload IDs',
      );
    }
  }

  private path(id: string): string {
    return join(this.dir, id);
  }

  private sessionDir(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) {
      throw new Error(`Not a session ID: ${sessionId}`);
    }
    return join(this.sessionsDir, sessionId);
  }

  /** Creates a directory the session user can list but not change. */
  private async readableDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
    // Explicitly: the API's umask may leave out the others' bits.
    await chmod(path, 0o755);
  }
}

/** `name`, or `name (2).ext` and so on if taken (case-insensitively). */
function uniqueName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const [stem, extension] =
    dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let candidate = name;
  for (let number = 2; taken.has(candidate.toLowerCase()); number++) {
    candidate = `${stem} (${number})${extension}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

/** A file name to show: no paths or control characters, at most 200 chars. */
function cleanName(name: string | null): string | null {
  const base = name?.split(/[\\/]/).at(-1) ?? '';
  const clean = [...base]
    .filter((char) => char >= ' ' && char !== '\u007f')
    .join('')
    .trim()
    .slice(0, 200);
  return clean && clean !== '.' && clean !== '..' ? clean : null;
}
