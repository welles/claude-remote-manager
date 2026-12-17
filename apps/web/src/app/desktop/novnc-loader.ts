import { InjectionToken } from '@angular/core';
import type RFB from '@novnc/novnc';

/** Loads noVNC's RFB client (its own chunk); replaced in tests. */
export const NOVNC_LOADER = new InjectionToken<() => Promise<typeof RFB>>(
  'NOVNC_LOADER',
  {
    providedIn: 'root',
    factory: () => () =>
      import('@novnc/novnc').then((module) => module.default),
  },
);

/** Opens the WebSocket of the VNC stream; replaced in tests. */
export const DESKTOP_SOCKET_FACTORY = new InjectionToken<
  (url: string) => WebSocket
>('DESKTOP_SOCKET_FACTORY', {
  providedIn: 'root',
  factory: () => (url: string) => new WebSocket(url),
});
