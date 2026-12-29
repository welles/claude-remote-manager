import { Global, Module } from '@nestjs/common';
import { LimitsModule } from '../limits/limits.module';
import { AccountTokens } from './account-tokens';
import {
  ANTHROPIC_API_URL,
  RemoteControlClient,
} from './remote-control-client';
import { RemoteControlController } from './remote-control.controller';
import { RemoteControlService } from './remote-control.service';

/** Sessions running elsewhere, reached over Remote Control. */
@Global()
@Module({
  imports: [LimitsModule],
  controllers: [RemoteControlController],
  providers: [
    // Fixed: the accounts' tokens go there.
    { provide: ANTHROPIC_API_URL, useValue: 'https://api.anthropic.com' },
    AccountTokens,
    RemoteControlClient,
    RemoteControlService,
  ],
  exports: [RemoteControlService],
})
export class RemoteControlModule {}
