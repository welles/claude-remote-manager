import { Body, Controller, Get, Param, Post, Put } from '@nestjs/common';
import type {
  SaveSecretRequest,
  SecretDto,
  SecretListResponse,
} from '@claude-remote-manager/shared-types';
import { SecretsService } from './secrets.service';

/**
 * Secrets; values are write-only (see the service). Deleting is in
 * `SecretRemovalController`, as it changes sessions.
 */
@Controller('secrets')
export class SecretsController {
  constructor(private readonly secrets: SecretsService) {}

  @Get()
  list(): SecretListResponse {
    return { secrets: this.secrets.list() };
  }

  @Get(':id')
  get(@Param('id') id: string): SecretDto {
    return this.secrets.get(id);
  }

  @Post()
  create(@Body() request: SaveSecretRequest): SecretDto {
    return this.secrets.create(request);
  }

  /** Name and description; the value only when given. */
  @Put(':id')
  update(
    @Param('id') id: string,
    @Body() request: SaveSecretRequest,
  ): SecretDto {
    return this.secrets.update(id, request);
  }
}
