import {
  ConflictException,
  Controller,
  Delete,
  Get,
  Inject,
  Optional,
  Post,
  Query,
  type OnModuleDestroy,
} from '@nestjs/common';
import type {
  GitHubLoginDto,
  GitHubStatusDto,
} from '@claude-remote-manager/shared-types';
import { GitHubLogin } from './github-login';
import { GitHubService } from './github.service';

/** State of the GitHub login for the UI, and the login itself. */
@Controller('github')
export class GitHubController implements OnModuleDestroy {
  constructor(
    private readonly github: GitHubService,
    // The type is a union: Nest needs the token named.
    @Optional()
    @Inject(GitHubLogin)
    private readonly login: GitHubLogin | null = null,
  ) {}

  /**
   * Whether GitHub is on, the owner's login, its scopes and organizations,
   * and how many repositories it can access. Never fails: problems are part
   * of the answer.
   */
  @Get('status')
  status(@Query('refresh') refresh?: string): Promise<GitHubStatusDto> {
    // `refresh=1` (the Settings page's Refresh) reads GitHub again, e.g.
    // after a new login.
    return this.github.status(refresh === '1' || refresh === 'true');
  }

  /** The login from the UI (`gh auth login --web`), see GitHubLogin. */
  @Get('login')
  loginState(): GitHubLoginDto {
    return this.requireLogin().state();
  }

  /** Starts a login; the page then polls `GET` for the device code. */
  @Post('login')
  startLogin(): GitHubLoginDto {
    return this.requireLogin().start();
  }

  @Delete('login')
  cancelLogin(): GitHubLoginDto {
    return this.requireLogin().cancel();
  }

  onModuleDestroy(): void {
    this.login?.stop();
  }

  private requireLogin(): GitHubLogin {
    if (!this.login) {
      throw new ConflictException('GitHub is off');
    }
    return this.login;
  }
}
