import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { GitHubController } from './github.controller';
import { GitHubIssues } from './github-issues';
import { GITHUB_FETCH, GitHubHttp, type FetchLike } from './github-http';
import { GitHubService } from './github.service';
import { GitHubLogin } from './github-login';
import { GitHubToken, ghTokenReader } from './github-token';

/**
 * GitHub as the owner (their `gh` login). Global, because repositories,
 * sessions and their tools all talk to GitHub. Tests replace
 * {@link GITHUB_FETCH} with a fake GitHub and {@link GitHubToken} with a
 * fixed token.
 */
@Global()
@Module({
  controllers: [GitHubController],
  providers: [
    {
      provide: GITHUB_FETCH,
      useValue: ((url, init) => fetch(url, init)) satisfies FetchLike,
    },
    {
      provide: GitHubToken,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        config.github
          ? new GitHubToken(ghTokenReader(config.github.ghExecutable))
          : null,
    },
    {
      provide: GitHubLogin,
      inject: [APP_CONFIG, GitHubToken],
      useFactory: (config: AppConfig, tokens: GitHubToken | null) =>
        config.github
          ? new GitHubLogin(config.github.ghExecutable, () =>
              tokens?.invalidate(),
            )
          : null,
    },
    {
      provide: GitHubHttp,
      inject: [GITHUB_FETCH],
      useFactory: (fetchImpl: FetchLike) => new GitHubHttp(fetchImpl),
    },
    {
      provide: GitHubService,
      inject: [GitHubToken, GitHubHttp],
      useFactory: (tokens: GitHubToken | null, http: GitHubHttp) =>
        new GitHubService(tokens, http),
    },
    {
      provide: GitHubIssues,
      inject: [GitHubService, GitHubHttp],
      useFactory: (github: GitHubService, http: GitHubHttp) =>
        new GitHubIssues(github, http),
    },
  ],
  exports: [GitHubService, GitHubHttp, GitHubToken, GitHubIssues],
})
export class GitHubModule {}
