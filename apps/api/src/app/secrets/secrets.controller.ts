import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import type {
  SaveSecretRequest,
  SecretDto,
  SecretListResponse,
} from '@claude-remote-manager/shared-types';
import { SecretsService } from './secrets.service';

/** Secrets; values are write-only (see the service). */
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

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): void {
    this.secrets.remove(id);
  }
}
