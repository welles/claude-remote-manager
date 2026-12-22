import {
  Body,
  Controller,
  Header,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import type {
  KeepSessionSecretRequest,
  PermissionResponseResult,
  ProvideSecretRequest,
  SessionDto,
  SessionSecretValue,
} from '@claude-remote-manager/shared-types';
import { SessionsService } from './sessions.service';

/**
 * The session's own secrets. Management routes like the others: refused to
 * session processes. A value is given out only for what the agent handed
 * over, with POST: it is recorded and never cached.
 */
@Controller('sessions/:id')
export class SessionSecretsController {
  constructor(private readonly sessions: SessionsService) {}

  /** The user enters the value a `request_secret` call waits for. */
  @Post('secret-requests/:requestId')
  @HttpCode(200)
  provide(
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Body() body: ProvideSecretRequest,
  ): Promise<PermissionResponseResult> {
    return this.sessions.provideSecret(id, requestId, body);
  }

  @Post('secrets/:secretId/value')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  value(
    @Param('id') id: string,
    @Param('secretId') secretId: string,
  ): SessionSecretValue {
    return this.sessions.retrieveSecret(id, secretId);
  }

  /** Stores the value as an app-wide secret too. */
  @Post('secrets/:secretId/keep')
  @HttpCode(200)
  keep(
    @Param('id') id: string,
    @Param('secretId') secretId: string,
    @Body() body: KeepSessionSecretRequest,
  ): SessionDto {
    return this.sessions.keepSecret(id, secretId, body);
  }
}
