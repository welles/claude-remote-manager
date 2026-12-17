import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import type {
  DesktopStatusDto,
  DesktopWindowDto,
} from '@claude-remote-manager/shared-types';
import { DesktopService } from './desktop.service';

/**
 * The desktop page: state, window list, bringing a window to the front,
 * starting Chrome. The picture itself comes over the WebSocket of
 * {@link DesktopGateway}.
 */
@Controller('desktop')
export class DesktopController {
  constructor(private readonly desktop: DesktopService) {}

  @Get()
  status(): DesktopStatusDto {
    return this.desktop.status();
  }

  @Get('windows')
  windows(): Promise<DesktopWindowDto[]> {
    return this.desktop.windows();
  }

  /** Brings the window to the front, maximized. */
  @Post('windows/:id/activate')
  @HttpCode(204)
  activate(@Param('id') id: string): Promise<void> {
    return this.desktop.activate(id);
  }

  @Post('chrome/start')
  @HttpCode(204)
  startChrome(): Promise<void> {
    return this.desktop.startChrome();
  }
}
