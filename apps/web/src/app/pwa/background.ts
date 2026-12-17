import type { Injector } from '@angular/core';
import { AppBadge } from './app-badge';
import { AppVersion } from './app-version';
import { PresenceReporter } from './presence-reporter';

/**
 * What runs in the background of every page, loaded after the start (not
 * part of the initial bundle): the presence for notifications, the app
 * icon's badge and the check for a new version of the app.
 */
export function startBackground(injector: Injector): void {
  injector.get(PresenceReporter).start();
  injector.get(AppBadge).start();
  injector.get(AppVersion).start();
}
