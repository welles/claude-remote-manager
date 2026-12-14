import { Controller, Get, Query } from '@nestjs/common';
import type { GitHubStatusDto } from '@claude-remote-manager/shared-types';
import { GitHubService } from './github.service';

/** State of the GitHub login for the UI. */
@Controller('github')
export class GitHubController {
  constructor(private readonly github: GitHubService) {}

  /**
   * Whether GitHub is on, the owner's login, its scopes and organizations,
   * and how many repositories it can access. Never fails: problems are part
   * of the answer.
   */
  @Get('status')
  status(@Query('refresh') refresh?: string): Promise<GitHubStatusDto> {
    // `refresh=1` (the Settings page's Refresh) reads GitHub again, e.g.
    // after a new `gh auth login` or `gh auth refresh`.
    return this.github.status(refresh === '1' || refresh === 'true');
  }
}
