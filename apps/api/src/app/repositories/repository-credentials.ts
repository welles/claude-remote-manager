import { Injectable } from '@nestjs/common';
import { githubTokenAuth, type GitAuth } from '../git/git-auth';
import { GitHubNotConfiguredError } from '../github/github-errors';
import { GitHubService } from '../github/github.service';
import type { RepositoryRecord } from './repository.repository';

/** A repository registered from GitHub (with its GitHub ID). */
export function isGitHubRepository(
  record: RepositoryRecord,
): record is RepositoryRecord & { githubRepositoryId: number } {
  return record.githubRepositoryId !== null;
}

/**
 * Credentials of the API's own git commands for a repository: for GitHub
 * repositories the owner's GitHub token (see `GitHubToken`); for
 * repositories registered by plain clone URL none (git uses the API's
 * environment: SSH key, credential helper).
 */
@Injectable()
export class RepositoryCredentials {
  constructor(private readonly github: GitHubService) {}

  /** The token for a GitHub repository; throws for other repositories. */
  async token(record: RepositoryRecord): Promise<string> {
    if (!isGitHubRepository(record)) {
      throw new Error(
        `${record.owner}/${record.name} is not a GitHub repository`,
      );
    }
    if (!this.github.configured) {
      throw new GitHubNotConfiguredError(
        `${record.owner}/${record.name} was registered from GitHub, but GitHub is off`,
      );
    }
    return this.github.token();
  }

  /** Auth for fetching; `null` for repositories without GitHub registration. */
  async readAuth(record: RepositoryRecord): Promise<GitAuth | null> {
    if (!isGitHubRepository(record)) {
      return null;
    }
    return githubTokenAuth(await this.token(record));
  }

  /** Auth for pushing; `null` for repositories without GitHub registration. */
  async writeAuth(record: RepositoryRecord): Promise<GitAuth | null> {
    return this.readAuth(record);
  }
}
