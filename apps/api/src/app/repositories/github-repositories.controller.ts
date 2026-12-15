import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import type { GitHubRepositoryListResponse } from '@claude-remote-manager/shared-types';
import { RepositoriesService } from './repositories.service';

function positiveInteger(value: string | undefined, name: string) {
  if (value === undefined || value === '') {
    return undefined;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new BadRequestException(`${name} must be a positive integer`);
  }
  return number;
}

/** Repositories the owner can access on GitHub. */
@Controller('github/repositories')
export class GitHubRepositoriesController {
  constructor(private readonly repositories: RepositoriesService) {}

  /**
   * Searchable, paginated list over the owner's repositories (own, as
   * collaborator and of their organizations); GitHub is asked at most once a minute unless
   * `refresh=true`; `unregistered=true` lists only those not registered
   * here.
   */
  @Get()
  list(
    @Query('query') query?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('refresh') refresh?: string,
    @Query('unregistered') unregistered?: string,
  ): Promise<GitHubRepositoryListResponse> {
    if (
      query !== undefined &&
      (typeof query !== 'string' || query.length > 200)
    ) {
      throw new BadRequestException(
        'query must be a string of at most 200 characters',
      );
    }
    return this.repositories.githubRepositories({
      query,
      page: positiveInteger(page, 'page'),
      perPage: positiveInteger(perPage, 'perPage'),
      refresh: refresh === 'true',
      unregistered: unregistered === 'true',
    });
  }
}
