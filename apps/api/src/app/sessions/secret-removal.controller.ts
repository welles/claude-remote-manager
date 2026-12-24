import { Controller, Delete, HttpCode, Param } from '@nestjs/common';
import { SessionManagementService } from './session-management.service';

/** Deleting a secret, which also changes the sessions that received it. */
@Controller('secrets')
export class SecretRemovalController {
  constructor(private readonly management: SessionManagementService) {}

  /**
   * Removes the value from the history of the archived sessions that
   * received the secret, then deletes it; 409 while others received it.
   */
  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): Promise<void> {
    return this.management.deleteSecret(id);
  }
}
