import { Controller, Get } from '@nestjs/common';
import type { ChromeBrowsersResponse } from '@claude-remote-manager/shared-types';
import { ChromeBrowsersService } from './chrome-browsers.service';

/**
 * Claude in Chrome's browsers per account, read-only (changes follow as
 * `chrome.browsers` frames; the browser of a session comes with it).
 */
@Controller('chrome')
export class ChromeController {
  constructor(private readonly browsers: ChromeBrowsersService) {}

  @Get()
  async get(): Promise<ChromeBrowsersResponse> {
    return {
      enabled: this.browsers.enabled,
      accounts: await this.browsers.all(),
    };
  }
}
