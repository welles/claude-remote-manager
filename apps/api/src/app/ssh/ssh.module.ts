import { homedir } from 'node:os';
import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { SshKeysController } from './ssh-keys.controller';
import { SshKeys } from './ssh-keys';

/** The SSH key of the user the API runs as (Settings page). */
@Module({
  controllers: [SshKeysController],
  providers: [
    {
      provide: SshKeys,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new SshKeys(homedir(), config.github?.ghExecutable ?? null),
    },
  ],
})
export class SshModule {}
