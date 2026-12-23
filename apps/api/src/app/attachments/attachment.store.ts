import { randomUUID } from 'node:crypto';
import { chmodSync, constants, existsSync, mkdirSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt, notInArray } from 'drizzle-orm';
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
import { IMAGE_HEAD_BYTES, sniffImageType } from './image-type';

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
  /** Removals of a message's copies still running, by directory. */
  private readonly removals = new Map<string, Promise<void>>();
  /** Uploads being written: files without a row yet. */
  private readonly uploading = new Set<string>();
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

  /** Refuses a file larger than {@link MAX_FILE_ATTACHMENT_BYTES}. */
  checkSize(size: number): void {
    if (size > MAX_FILE_ATTACHMENT_BYTES) {
      throw new PayloadTooLargeException(
        `The file is larger than ${MAX_FILE_ATTACHMENT_BYTES / 1000 / 1000} MB`,
      );
    }
  }

  /**
   * Stores an upload (not yet part of a message), written to disk as it
   * arrives: it is never held in memory as a whole. An image of a type
   * Claude accepts, by its content, and of at most
   * {@link MAX_IMAGE_ATTACHMENT_BYTES} is an image; anything else a file.
   * `declaredType`: the type the browser gave (a file's `X-Media-Type`).
   */
  async create(
    data: Buffer | AsyncIterable<Buffer>,
    declaredType: string,
    name: string | null,
  ): Promise<AttachmentDto> {
    const id = randomUUID();
    let size = 0;
    let head = Buffer.alloc(0);
    const checkSize = (total: number) => this.checkSize(total);
    async function* checked(): AsyncGenerator<Buffer> {
      for await (const chunk of Buffer.isBuffer(data) ? [data] : data) {
        size += chunk.length;
        checkSize(size);
        if (head.length < IMAGE_HEAD_BYTES) {
          head = Buffer.concat([
            head,
            chunk.subarray(0, IMAGE_HEAD_BYTES - head.length),
          ]);
        }
        yield chunk;
      }
    }
    // Until the row exists, this keeps the sweep off the file.
    this.uploading.add(id);
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(this.path(id), checked(), { mode: 0o600, flag: 'wx' });
      if (size === 0) {
        throw new BadRequestException('The file is empty');
      }
      const image =
        size <= MAX_IMAGE_ATTACHMENT_BYTES ? sniffImageType(head) : null;
      const kind: AttachmentKind = image ? 'image' : 'file';
      // A file's type is only shown (and named to the engine); it is served
      // as a download whatever it says.
      const mediaType =
        image ?? (MEDIA_TYPE.test(declaredType) ? declaredType : FALLBACK_TYPE);
      const row = this.db
        .insert(attachments)
        .values({ id, name: cleanName(name), mediaType, size, kind })
        .returning()
        .get();
      return toDto(row);
    } catch (error) {
      await rm(this.path(id), { force: true });
      throw error;
    } finally {
      this.uploading.delete(id);
    }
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
   * this message's (a repeated send, e.g. a withdrawn message sent again):
   * the message then has exactly these, those left out are removed.
   * Returns them in the given order.
   */
  claim(ids: string[], sessionId: string, messageId: string): AttachmentDto[] {
    this.validate(ids);
    return this.db.transaction((tx) => {
      // Removed from the message before it was sent again: gone for good
      // (the sweep removes the file, `agentFiles` the copy).
      tx.delete(attachments)
        .where(
          and(
            eq(attachments.sessionId, sessionId),
            eq(attachments.messageId, messageId),
            ...(ids.length > 0 ? [notInArray(attachments.id, ids)] : []),
          ),
        )
        .run();
      if (ids.length === 0) {
        return [];
      }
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
   * The files of a message as the engine gets them: copied (afresh) to
   * `<attachmentsDir>/<session>/<message>/<name>`, readable by the session
   * user but not writable (owned by the API; in `single-user` mode the
   * session is that user), each under its own name (`name (2).ext` when two
   * have the same; shortened to what the file system takes). Copies of
   * files no longer in the message are removed.
   */
  async agentFiles(sessionId: string, messageId: string): Promise<AgentFile[]> {
    if (!UUID.test(messageId)) {
      throw new Error(`Not a message ID: ${messageId}`);
    }
    const files = this.forMessage(sessionId, messageId).filter(
      (attachment) => attachment.kind === 'file',
    );
    const dir = join(this.sessionDir(sessionId), messageId);
    // Not while the copies of this message are being removed.
    const removal = this.removals.get(dir);
    if (removal) {
      await removal.catch(() => undefined);
    }
    if (files.length === 0) {
      // Copies of files removed from a message sent again. (Checked first
      // without waiting: most messages never had files.)
      if (existsSync(dir)) {
        await rm(dir, { recursive: true, force: true });
      }
      return [];
    }
    await this.readableDir(this.sessionsDir);
    await this.readableDir(this.sessionDir(sessionId));
    await this.readableDir(dir);
    const taken = new Set<string>();
    const result: AgentFile[] = [];
    for (const file of files) {
      const name = uniqueName(fileSystemName(file.name ?? 'file'), taken);
      const path = join(dir, name);
      // Afresh: whatever is there (a changed copy, a symlink) is replaced.
      await rm(path, { force: true, recursive: true });
      await copyFile(this.path(file.id), path, constants.COPYFILE_EXCL);
      await chmod(path, 0o444);
      result.push({ path, name, mediaType: file.mediaType, size: file.size });
    }
    const names = new Set(result.map((file) => file.name));
    for (const entry of await readdir(dir)) {
      if (!names.has(entry)) {
        await rm(join(dir, entry), { recursive: true, force: true });
      }
    }
    return result;
  }

  /**
   * Removes the copies of a message's files (the uploads stay). A copy of
   * the same message made meanwhile ({@link agentFiles}) waits for it.
   */
  async removeMessageFiles(
    sessionId: string,
    messageId: string,
  ): Promise<void> {
    if (!UUID.test(messageId)) {
      return;
    }
    const dir = join(this.sessionDir(sessionId), messageId);
    if (!existsSync(dir)) {
      return;
    }
    const removal = rm(dir, { recursive: true, force: true }).finally(() => {
      if (this.removals.get(dir) === removal) {
        this.removals.delete(dir);
      }
    });
    this.removals.set(dir, removal);
    await removal;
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
      // Files first: a file listed here has its row already, or is still
      // being uploaded.
      const files = await readdir(this.dir);
      const known = new Set([
        ...this.uploading,
        ...this.db
          .select({ id: attachments.id })
          .from(attachments)
          .all()
          .map((row) => row.id),
      ]);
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

  /** Creates a directory sessions can list. */
  private async readableDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
    // Explicitly: the API's umask may leave out the others' bits.
    await chmod(path, 0o755);
  }
}

/** UTF-8 bytes a copy's name may have: 255 minus room for ` (99)`. */
const NAME_BYTES = 240;

const splitName = (name: string): [string, string] => {
  const dot = name.lastIndexOf('.');
  // An extension of reasonable length only (`.xlsx`, not half a name).
  return dot > 0 && name.length - dot <= 16
    ? [name.slice(0, dot), name.slice(dot)]
    : [name, ''];
};

/**
 * A name the file system takes: at most {@link NAME_BYTES} bytes of UTF-8,
 * the stem shortened (whole characters), the extension kept.
 */
export function fileSystemName(name: string): string {
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
  if (bytes(name) <= NAME_BYTES) {
    return name;
  }
  const [stem, extension] = splitName(name);
  const chars = [...stem];
  while (chars.length > 1 && bytes(chars.join('') + extension) > NAME_BYTES) {
    chars.pop();
  }
  return chars.join('').trimEnd() + extension;
}

/** `name`, or `name (2).ext` and so on if taken (case-insensitively). */
function uniqueName(name: string, taken: Set<string>): string {
  const [stem, extension] = splitName(name);
  let candidate = name;
  for (let number = 2; taken.has(candidate.toLowerCase()); number++) {
    candidate = `${stem} (${number})${extension}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

/**
 * A file name to show: no paths or control characters, at most 200
 * characters (whole code points; a long stem is shortened, the extension
 * kept).
 */
function cleanName(name: string | null): string | null {
  const base = name?.split(/[\\/]/).at(-1) ?? '';
  const full = [...base]
    .filter((char) => char >= ' ' && char !== '\u007f')
    .join('')
    .trim();
  const [stem, extension] = splitName(full);
  const clean =
    [...full].length <= 200
      ? full
      : [...stem]
          .slice(0, 200 - [...extension].length)
          .join('')
          .trimEnd() + extension;
  return clean && clean !== '.' && clean !== '..' ? clean : null;
}
