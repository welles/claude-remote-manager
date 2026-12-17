import { Controller, Get, Optional } from '@nestjs/common';
import type { HealthResponse } from '@claude-remote-manager/shared-types';
import { WebFiles } from '../web/web-files';

@Controller('health')
export class HealthController {
  constructor(@Optional() private readonly webFiles?: WebFiles) {}

  @Get()
  getHealth(): HealthResponse {
    return {
      status: 'ok',
      version: process.env.APP_VERSION || '0.0.0',
      commit: process.env.APP_COMMIT || null,
      commitTime: process.env.APP_COMMIT_TIME || null,
      webBuild: this.webFiles?.currentBuild() ?? null,
    };
  }
}
