import {
  BadGatewayException,
  ConflictException,
  Controller,
  Get,
  InternalServerErrorException,
  Post,
} from '@nestjs/common';
import type { SshKeyDto } from '@claude-remote-manager/shared-types';
import {
  SshKeyCommandError,
  SshKeyExistsError,
  SshKeyGitHubError,
  SshKeyGitHubUnavailableError,
  SshKeyMissingError,
  SshKeys,
} from './ssh-keys';

/** The comment of a key the app creates. */
export const SSH_KEY_COMMENT = 'claude-remote-manager';

function mapped(error: unknown): never {
  if (
    error instanceof SshKeyExistsError ||
    error instanceof SshKeyMissingError ||
    error instanceof SshKeyGitHubUnavailableError
  ) {
    throw new ConflictException(error.message);
  }
  if (error instanceof SshKeyGitHubError) {
    throw new BadGatewayException(error.message);
  }
  if (error instanceof SshKeyCommandError) {
    throw new InternalServerErrorException(error.message);
  }
  throw error;
}

/** The SSH key of the user the API runs as, see SshKeys. */
@Controller('ssh-key')
export class SshKeysController {
  constructor(private readonly keys: SshKeys) {}

  @Get()
  status(): Promise<SshKeyDto> {
    return this.keys.status();
  }

  /** Creates the key; 409 when one exists. */
  @Post()
  create(): Promise<SshKeyDto> {
    return this.keys.create(SSH_KEY_COMMENT).catch(mapped);
  }

  /** Adds the key to the owner's GitHub account. */
  @Post('github')
  addToGitHub(): Promise<SshKeyDto> {
    return this.keys.addToGitHub().catch(mapped);
  }
}
