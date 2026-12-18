import { Module } from '@nestjs/common';
import { ChromeBrowserRepository } from './chrome-browser.repository';
import { ChromeBrowsersService } from './chrome-browsers.service';
import { ChromeController } from './chrome.controller';

/**
 * Claude in Chrome in the session view: which browsers are connected to
 * an account and which one a session uses, read from the sessions' tool
 * calls (the sessions module connects it).
 */
@Module({
  controllers: [ChromeController],
  providers: [ChromeBrowserRepository, ChromeBrowsersService],
  exports: [ChromeBrowserRepository, ChromeBrowsersService],
})
export class ChromeModule {}
