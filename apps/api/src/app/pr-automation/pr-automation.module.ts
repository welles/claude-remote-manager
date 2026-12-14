import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { GitHubHttp } from '../github/github-http';
import { GitHubService } from '../github/github.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { PreviewsModule } from '../previews/previews.module';
import { RepositoriesModule } from '../repositories/repositories.module';
import { SessionsModule } from '../sessions/sessions.module';
import { PrAutomationController } from './pr-automation.controller';
import {
  automationTiming,
  PR_AUTOMATION_TIMING,
  PrAutomationService,
} from './pr-automation.service';
import { PullRequestChecksService } from './pull-request-checks.service';
import { PullRequestFeedback } from './pull-request-feedback';

/**
 * PR automation: autofix, automerge and autoclose of session pull
 * requests, fed by polling.
 */
@Module({
  imports: [
    SessionsModule,
    NotificationsModule,
    RepositoriesModule,
    PreviewsModule,
  ],
  controllers: [PrAutomationController],
  providers: [
    {
      provide: PR_AUTOMATION_TIMING,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => automationTiming(config),
    },
    {
      provide: PullRequestFeedback,
      inject: [GitHubService, GitHubHttp],
      useFactory: (github: GitHubService, http: GitHubHttp) =>
        new PullRequestFeedback(github, http),
    },
    PullRequestChecksService,
    PrAutomationService,
  ],
})
export class PrAutomationModule {}
