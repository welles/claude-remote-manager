import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A file of an environment to write for a process. */
export interface MaterializedFile {
  variable: string;
  fileName: string;
  content: string;
}

/** Files written for one process, see {@link EnvironmentFiles.write}. */
export interface WrittenFiles {
  /** Directory of the files; remove it with {@link EnvironmentFiles.remove}. */
  dir: string;
  /** Paths of the files in it. */
  paths: string[];
  /** Variables with the files' paths. */
  env: Record<string, string>;
}

/**
 * Writes the files of an environment for one process of a session (the
 * Claude Code process or a setup script) into a directory of its own below
 * `root`, outside the session's clones (directories `0700`, files `0600`).
 * {@link remove} unlinks the known files and removes the
 * empty directory, nothing recursive. The root is checked to be a real
 * directory of the API's user (it may sit in a shared temporary
 * directory).
 */
export class EnvironmentFiles {
  constructor(private readonly root: string) {}

  async write(
    sessionId: string,
    files: MaterializedFile[],
  ): Promise<WrittenFiles | null> {
    if (files.length === 0) {
      return null;
    }
    await this.ensureRoot();
    const dir = join(this.root, `${sessionId}-${randomUUID()}`);
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700);
    const written: WrittenFiles = { dir, paths: [], env: {} };
    try {
      for (const file of files) {
        const path = join(dir, file.fileName);
        await writeFile(path, file.content, { mode: 0o600, flag: 'wx' });
        written.paths.push(path);
        written.env[file.variable] = path;
      }
      return written;
    } catch (error) {
      await this.remove(written);
      throw error;
    }
  }

  /** Removes what {@link write} returned: its files, then the directory. */
  async remove(written: WrittenFiles): Promise<void> {
    for (const path of written.paths) {
      await rm(path, { force: true });
    }
    await rmdir(written.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }

  /**
   * Removes the files of all processes (at startup: none runs).
   */
  async clear(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stats = await lstat(this.root);
    const uid = process.getuid?.();
    if (!stats.isDirectory() || (uid !== undefined && stats.uid !== uid)) {
      throw new Error(
        `${this.root} is not a directory of the app; environment files are not written`,
      );
    }
    // Explicitly, whatever the umask.
    await chmod(this.root, 0o700);
  }
}
