import {
  Global,
  Inject,
  Logger,
  Module,
  type OnModuleInit,
} from '@nestjs/common';
import {
  APP_CONFIG,
  SECRETS_KEY_VARIABLE,
  type AppConfig,
} from '../config/app-config';
import { SecretCipher } from './secret-cipher';
import { SecretFiles } from './secret-files';
import { SecretsController } from './secrets.controller';
import { SECRET_CIPHER, SecretsService } from './secrets.service';

@Global()
@Module({
  controllers: [SecretsController],
  providers: [
    {
      provide: SECRET_CIPHER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new SecretCipher(
          config.secretsKeyFile,
          process.env[SECRETS_KEY_VARIABLE],
        ),
    },
    {
      provide: SecretFiles,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new SecretFiles(config.secretFilesDir),
    },
    SecretsService,
  ],
  exports: [SecretsService, SecretFiles],
})
export class SecretsModule implements OnModuleInit {
  private readonly logger = new Logger(SecretsModule.name);

  constructor(@Inject(SecretFiles) private readonly files: SecretFiles) {}

  /** Files of processes from before a restart are no longer needed. */
  async onModuleInit(): Promise<void> {
    try {
      await this.files.clear();
    } catch (error) {
      this.logger.warn(`Could not remove old secret files: ${String(error)}`);
    }
  }
}
