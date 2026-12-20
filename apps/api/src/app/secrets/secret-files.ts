import { chmod, lstat, mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Writes the secrets a session received into a directory of its own below
 * `root`, outside home and clones (directories `0700`, files `0600`), one
 * file per secret named like it. The files exist until the session's
 * process ends ({@link removeSession}); {@link removeSession} unlinks the
 * files it wrote and removes the empty directory, nothing recursive. The
 * root is checked to be a real directory of the API's user (it may sit in
 * a shared temporary directory).
 */
export class SecretFiles {
  /** Names of the files written, by session. */
  private readonly written = new Map<string, Set<string>>();

  constructor(private readonly root: string) {}

  /**
   * Writes a secret for a session and returns its path. An existing file of
   * that name is replaced (unlinked first, so nothing planted there, such
   * as a symbolic link, is written through). `sessionId` and `name` must be
   * single path segments (a UUID, a secret name).
   */
  async write(
    sessionId: string,
    name: string,
    content: string,
  ): Promise<string> {
    if (!isSegment(sessionId) || !isSegment(name)) {
      throw new Error('Invalid session ID or secret name');
    }
    await this.ensureRoot();
    const dir = join(this.root, sessionId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stats = await lstat(dir);
    if (!stats.isDirectory()) {
      throw new Error(`${dir} is not a directory; the secret is not written`);
    }
    await chmod(dir, 0o700);
    const path = join(dir, name);
    let names = this.written.get(sessionId);
    if (!names) {
      names = new Set();
      this.written.set(sessionId, names);
    }
    names.add(name);
    await rm(path, { force: true });
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
    return path;
  }

  /** Removes the files written for a session, then its directory. */
  async removeSession(sessionId: string): Promise<void> {
    const names = this.written.get(sessionId);
    if (!names) {
      return;
    }
    this.written.delete(sessionId);
    const dir = join(this.root, sessionId);
    for (const name of names) {
      await rm(join(dir, name), { force: true });
    }
    await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }

  /** Removes the files of all sessions (at startup: no process runs). */
  async clear(): Promise<void> {
    this.written.clear();
    await rm(this.root, { recursive: true, force: true });
  }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stats = await lstat(this.root);
    const uid = process.getuid?.();
    if (!stats.isDirectory() || (uid !== undefined && stats.uid !== uid)) {
      throw new Error(
        `${this.root} is not a directory of the app; secrets are not written`,
      );
    }
    // Explicitly, whatever the umask.
    await chmod(this.root, 0o700);
  }
}

function isSegment(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,100}$/.test(value);
}
