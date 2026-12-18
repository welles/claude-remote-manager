import {
  Injectable,
  InjectionToken,
  inject,
  signal,
  type OnDestroy,
} from '@angular/core';
import { Subject } from 'rxjs';
import { AccessSession } from '../pwa/access-session';
import {
  HEARTBEAT_MS,
  HEARTBEAT_TIMEOUT_MS,
  SESSION_PROTOCOL_VERSION,
  type ClientMessage,
  type LogPosition,
  type ServerMessage,
} from '@claude-remote-manager/shared-types';

/** Tells the socket how far a subscriber has seen a session's log. */
export type PositionSource = () => LogPosition | null;

/** Creates the WebSocket; replaced in tests. */
export const WEBSOCKET_FACTORY = new InjectionToken<(url: string) => WebSocket>(
  'WEBSOCKET_FACTORY',
  { providedIn: 'root', factory: () => (url: string) => new WebSocket(url) },
);

/** Delays between reconnect attempts, in ms; the last one repeats. */
export const RECONNECT_DELAYS = [500, 1000, 2000, 5000, 10000];

/**
 * The WebSocket connection to the API (`/api/ws`). Connects on first use,
 * reconnects automatically and subscribes to the same sessions again; with
 * a known log position the server sends only the newer events.
 */
@Injectable({ providedIn: 'root' })
export class SessionSocket implements OnDestroy {
  private readonly createSocket = inject(WEBSOCKET_FACTORY);
  private socket: WebSocket | null = null;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly subscriptions = new Map<string, PositionSource>();
  private readonly incoming = new Subject<ServerMessage>();
  private readonly connectedChanges = new Subject<boolean>();
  private readonly access = inject(AccessSession);
  /** When the open connection last brought a frame (see `watch`). */
  private lastFrameAt = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private unwatch: (() => void) | null = null;

  /** Whether the connection is open. */
  readonly connected = signal(false);
  /** Set when the server speaks a protocol version this app does not know. */
  readonly incompatible = signal(false);
  /** All frames from the server. */
  readonly messages$ = this.incoming.asObservable();
  /** `true` when the connection opens, `false` when it closes. */
  readonly connectedChanges$ = this.connectedChanges.asObservable();

  /** Ends the connection with its timers and listeners (tests). */
  ngOnDestroy(): void {
    this.stopWatching();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  /** Opens the connection if it is not open or opening yet. */
  connect(): void {
    if (this.socket || this.incompatible()) {
      return;
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = this.createSocket(`${protocol}//${location.host}/api/ws`);
    this.socket = socket;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      this.watch(socket);
      this.attempt = 0;
      this.connected.set(true);
      this.access.reachable();
      this.connectedChanges.next(true);
      for (const [sessionId, position] of this.subscriptions) {
        this.sendSubscribe(sessionId, position);
      }
    };
    socket.onmessage = (event: MessageEvent<string>) => {
      if (this.socket !== socket) {
        return;
      }
      this.lastFrameAt = Date.now();
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      if (
        message.type === 'hello' &&
        message.protocolVersion !== SESSION_PROTOCOL_VERSION
      ) {
        this.incompatible.set(true);
        socket.close();
        return;
      }
      if (message.type === 'ping') {
        return;
      }
      this.incoming.next(message);
    };
    socket.onclose = () => {
      if (this.socket !== socket) {
        return;
      }
      this.stopWatching();
      this.socket = null;
      this.connected.set(false);
      if (opened) {
        this.connectedChanges.next(false);
      } else {
        // Refused or unreachable: maybe the Access sign-in expired (the
        // upgrade then ends at the Access login, which a WebSocket cannot
        // show).
        void this.access.check();
      }
      this.scheduleReconnect();
    };
  }

  /**
   * Receive the history and live events of a session, also after
   * reconnects. `position` reports what the subscriber has seen so far.
   */
  subscribe(sessionId: string, position: PositionSource = () => null): void {
    this.subscriptions.set(sessionId, position);
    this.connect();
    this.sendSubscribe(sessionId, position);
  }

  unsubscribe(sessionId: string): void {
    this.subscriptions.delete(sessionId);
    this.send({ type: 'unsubscribe', sessionId });
  }

  /** Sends a frame; returns false if the connection is not open. */
  send(message: ClientMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private sendSubscribe(sessionId: string, position: PositionSource): void {
    const after = position();
    this.send(
      after
        ? { type: 'subscribe', sessionId, after }
        : { type: 'subscribe', sessionId },
    );
  }

  /**
   * The server sends a frame at least every {@link HEARTBEAT_MS}: a
   * connection that stays silent much longer was dropped on the way (a
   * proxy closes idle ones without telling the browser), and the browser's
   * own close would take minutes. It is given up, and the socket connects
   * again (its subscribers load what they missed).
   */
  private watch(socket: WebSocket): void {
    this.stopWatching();
    this.lastFrameAt = Date.now();
    const check = () => {
      if (
        this.socket !== socket ||
        Date.now() - this.lastFrameAt < HEARTBEAT_TIMEOUT_MS
      ) {
        return;
      }
      this.stopWatching();
      // As if closed: the late close event of this socket is ignored.
      this.socket = null;
      socket.close();
      this.connected.set(false);
      this.connectedChanges.next(false);
      this.scheduleReconnect();
    };
    this.watchdog = setInterval(check, HEARTBEAT_MS);
    // Back from sleep or another network: no need to wait for the timer.
    // A second later: a page that was frozen gets its buffered frames
    // first, so a working connection is not given up.
    let soon: ReturnType<typeof setTimeout> | null = null;
    const now = () => {
      if (document.visibilityState === 'visible' && !soon) {
        soon = setTimeout(() => {
          soon = null;
          check();
        }, 1000);
      }
    };
    document.addEventListener('visibilitychange', now);
    window.addEventListener('online', now);
    window.addEventListener('focus', now);
    this.unwatch = () => {
      if (soon) {
        clearTimeout(soon);
      }
      document.removeEventListener('visibilitychange', now);
      window.removeEventListener('online', now);
      window.removeEventListener('focus', now);
    };
  }

  private stopWatching(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.unwatch?.();
    this.unwatch = null;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.incompatible()) {
      return;
    }
    const delay =
      RECONNECT_DELAYS[Math.min(this.attempt, RECONNECT_DELAYS.length - 1)];
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
