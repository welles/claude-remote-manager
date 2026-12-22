import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

/** The directory of one process of a session and the files in it. */
interface ProcessFiles {
  dir: string;
  /** Created (once) when the first secret is written. */
  ready: Promise<void> | null;
  names: Set<string>;
  /** The process ended: nothing more is written there. */
  closed: boolean;
}

/**
 * Writes the secrets a session received below `root`, outside home and
 * clones, into a directory of the session's current process
 * (`<session>-<uuid>`, `0700`), one file per secret named like it
 * (`0600`). {@link removeSession} (when the process ends) forgets that
 * directory at once, so a later process writes into a new one, then
 * unlinks the files it wrote and removes the empty directory, nothing
 * recursive. The root is checked to be a real directory of the API's user
 * (it may sit in a shared temporary directory).
 */
export class SecretFiles {
  /** The current process's files, by session. */
  private readonly current = new Map<string, ProcessFiles>();

  constructor(private readonly root: string) {}

  /**
   * Writes a secret for a session and returns its path. The content goes to
   * a new file first, which then replaces any file of that name (so
   * nothing planted there, such as a symbolic link, is written through,
   * and parallel writes of one secret do not fail). `sessionId` and `name`
   * must be single path segments (a UUID, a secret name).
   */
  async write(
    sessionId: string,
    name: string,
    content: string | Buffer,
  ): Promise<string> {
    if (!isSegment(sessionId) || !isSegment(name)) {
      throw new Error('Invalid session ID or secret name');
    }
    let files = this.current.get(sessionId);
    if (!files) {
      files = {
        dir: join(this.root, `${sessionId}-${randomUUID()}`),
        ready: null,
        names: new Set(),
        closed: false,
      };
      this.current.set(sessionId, files);
    }
    const dir = files.dir;
    const current = files;
    current.ready ??= this.createDir(dir).catch((error: unknown) => {
      // Tried again with the next secret.
      current.ready = null;
      throw error;
    });
    await current.ready;
    if (current.closed) {
      throw new Error('The process of the session ended meanwhile');
    }
    files.names.add(name);
    const path = join(dir, name);
    const temporary = join(dir, `.${name}.${randomUUID()}`);
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    if (current.closed) {
      // Removed while it was written: not left behind.
      await rm(path, { force: true });
      await rmdir(dir).catch(() => undefined);
      throw new Error('The process of the session ended meanwhile');
    }
    return path;
  }

  /** Removes the files written for a session's process, then its directory. */
  async removeSession(sessionId: string): Promise<void> {
    const files = this.current.get(sessionId);
    if (!files) {
      return;
    }
    this.current.delete(sessionId);
    files.closed = true;
    await files.ready?.catch(() => undefined);
    for (const name of files.names) {
      await rm(join(files.dir, name), { force: true });
    }
    await rmdir(files.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }

  /**
   * Removes the files of all sessions (at startup: no process runs). Only
   * when the root is a directory of the app's user: never a directory
   * configured by mistake that belongs to someone else.
   */
  async clear(): Promise<void> {
    this.current.clear();
    let stats;
    try {
      stats = await lstat(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    this.checkRoot(stats);
    await rm(this.root, { recursive: true, force: true });
  }

  private async createDir(dir: string): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    this.checkRoot(await lstat(this.root));
    // Explicitly, whatever the umask.
    await chmod(this.root, 0o700);
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700);
  }

  private checkRoot(stats: Awaited<ReturnType<typeof lstat>>): void {
    const uid = process.getuid?.();
    if (!stats.isDirectory() || (uid !== undefined && stats.uid !== uid)) {
      throw new Error(
        `${this.root} is not a directory of the app; secrets are not written or removed there`,
      );
    }
  }
}

function isSegment(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,100}$/.test(value);
}
