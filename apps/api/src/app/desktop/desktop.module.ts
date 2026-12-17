import { Global, Module } from '@nestjs/common';
import { DesktopController } from './desktop.controller';
import { DesktopGateway } from './desktop.gateway';
import { DesktopService } from './desktop.service';

/**
 * The desktop of the machine in the browser (VNC over a WebSocket of the
 * app's own) and Chrome for Claude in Chrome. Global: the agent runner
 * asks it to start Chrome.
 */
@Global()
@Module({
  controllers: [DesktopController],
  providers: [DesktopService, DesktopGateway],
  exports: [DesktopService],
})
export class DesktopModule {}
