import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type {
  RemoteControlSettings,
  RemoteEventsPage,
  RemoteSessionsResponse,
} from '@claude-remote-manager/shared-types';
import { RemoteControlService } from './remote-control.service';

/**
 * Sessions reachable over Remote Control. Their live events come over the
 * WebSocket (`remote.subscribe`).
 */
@Controller('remote-control')
export class RemoteControlController {
  constructor(private readonly remote: RemoteControlService) {}

  @Get('settings')
  settings(): RemoteControlSettings {
    return this.remote.settings();
  }

  @Patch('settings')
  updateSettings(@Body() body: unknown): RemoteControlSettings {
    return this.remote.updateSettings(body);
  }

  @Get('sessions')
  sessions(): Promise<RemoteSessionsResponse> {
    return this.remote.list();
  }

  @Get('accounts/:accountId/sessions/:id/events')
  events(
    @Param('accountId') accountId: string,
    @Param('id') id: string,
    @Query('before') before: unknown,
  ): Promise<RemoteEventsPage> {
    return this.remote.eventsBefore(accountId, id, before);
  }

  @Post('accounts/:accountId/sessions/:id/messages')
  @HttpCode(204)
  send(
    @Param('accountId') accountId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<void> {
    return this.remote.send(accountId, id, body);
  }
}
