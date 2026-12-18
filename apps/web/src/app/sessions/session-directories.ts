import { Component, computed, input } from '@angular/core';
import {
  isActiveDirectory,
  type RepositoryAdditionState,
  type SessionDirectoryDto,
} from '@claude-remote-manager/shared-types';

/** Tags of repositories added while the session ran. */
export const ADDITION_LABELS: Record<RepositoryAdditionState, string> = {
  preparing: 'adding…',
  failed: 'not added',
  held: 'held: setup failed',
  ready: 'added',
  retired: 'removed after its pull request',
};

/** Name of a session directory: repository, scratch or the directory. */
export function directoryName(directory: SessionDirectoryDto): string {
  if (directory.repository) {
    return directory.repository.fullName;
  }
  if (directory.kind === 'scratch') {
    return 'Scratch directory';
  }
  return directory.path.split('/').filter(Boolean).at(-1) ?? directory.path;
}

/**
 * The names of directories, each once in their order: further clones of a
 * repository (add_branch) are counted, `acme/app ×2`.
 */
export function directoryNames(
  directories: SessionDirectoryDto[],
  nameOf: (directory: SessionDirectoryDto) => string = directoryName,
): string[] {
  return groupDirectories(directories).map(({ directories: group }) =>
    group.length > 1
      ? `${nameOf(group[0])} ×${group.length}`
      : nameOf(group[0]),
  );
}

/** Whether a directory is in use: not removed, its addition (if any) done. */
export function isLiveDirectory(directory: SessionDirectoryDto): boolean {
  return isActiveDirectory(directory) && directory.state !== 'removed';
}

/**
 * The directories a session counts: those in use, or, once all were removed
 * (cleaned up), the active ones, so the session keeps its names.
 */
export function directoriesInUse(
  directories: SessionDirectoryDto[],
): SessionDirectoryDto[] {
  const live = directories.filter(isLiveDirectory);
  return live.length > 0 ? live : directories.filter(isActiveDirectory);
}

/** The directories of one repository (or one other directory). */
export interface DirectoryGroup {
  key: string;
  name: string;
  directories: SessionDirectoryDto[];
  /** How many of them are in use ({@link isLiveDirectory}). */
  live: number;
}

/**
 * Directories grouped by repository (other directories by path), in the
 * order of their first directory: the clones of add_branch appear under
 * one name.
 */
export function groupDirectories(
  directories: SessionDirectoryDto[],
): DirectoryGroup[] {
  const groups = new Map<string, DirectoryGroup>();
  for (const directory of directories) {
    const key = directory.repository
      ? `repository:${directory.repository.id}`
      : `path:${directory.path}`;
    const group = groups.get(key) ?? {
      key,
      name: directoryName(directory),
      directories: [],
      live: 0,
    };
    group.directories.push(directory);
    group.live += isLiveDirectory(directory) ? 1 : 0;
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * A path of the session, short: relative to the working directory, or the
 * repository's name and the path in its clone; other paths unchanged.
 */
export function sessionPath(
  path: string,
  directories: SessionDirectoryDto[],
): string {
  for (const directory of directories) {
    const root = directory.path.replace(/\/+$/, '');
    if (path.startsWith(`${root}/`)) {
      const relative = path.slice(root.length + 1);
      return directory.role === 'main' || directories.length === 1
        ? relative
        : `${directoryName(directory)}/${relative}`;
    }
  }
  return path;
}

/**
 * A command or path from a tool call with the session's directories
 * shortened like {@link sessionPath}: `/…/sessions/x/acme/app/src/a.ts`
 * becomes `src/a.ts`, the working directory itself `.`.
 */
export function relativePaths(
  text: string,
  directories: SessionDirectoryDto[],
): string {
  const roots = directories
    .map((directory) => ({
      root: directory.path.replace(/\/+$/, ''),
      prefix:
        directory.role === 'main' || directories.length === 1
          ? ''
          : `${directoryName(directory)}/`,
    }))
    .filter(({ root }) => root.length > 1)
    .sort((a, b) => b.root.length - a.root.length);
  let result = text;
  for (const { root, prefix } of roots) {
    result = result
      .split(`${root}/`)
      .join(prefix)
      .replace(
        new RegExp(
          `${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s'"])`,
          'g',
        ),
        prefix ? prefix.slice(0, -1) : '.',
      );
  }
  return result;
}

/**
 * The directories of a session (collapsed: repository names), by
 * repository: further clones of one are listed under its name.
 */
@Component({
  selector: 'app-session-directories',
  host: { class: 'block' },
  templateUrl: './session-directories.html',
})
export class SessionDirectories {
  readonly directories = input.required<SessionDirectoryDto[]>();
  protected readonly additionLabels = ADDITION_LABELS;
  /**
   * Repository names (or project) for the collapsed list, clones in use
   * counted (removed and failed ones are listed when expanded).
   */
  protected readonly summary = computed(() =>
    directoryNames(
      this.directories().some(isActiveDirectory)
        ? directoriesInUse(this.directories())
        : this.directories(),
    ).join(' + '),
  );
  protected readonly groups = computed(() =>
    groupDirectories(this.directories()),
  );
}
