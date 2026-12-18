import { TestBed } from '@angular/core/testing';
import {
  HEARTBEAT_MS,
  HEARTBEAT_TIMEOUT_MS,
  SESSION_PROTOCOL_VERSION,
  type ServerMessage,
} from '@claude-remote-manager/shared-types';
import {
  RECONNECT_DELAYS,
  SessionSocket,
  WEBSOCKET_FACTORY,
} from './session-socket';
import { FakeWebSocket, fakeWebSocketFactory } from './testing/fake-websocket';

describe('SessionSocket', () => {
  let socket: SessionSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
      ],
    });
    socket = TestBed.inject(SessionSocket);
  });

  afterEach(() => vi.useRealTimers());

  it('connects lazily to /api/ws and forwards server frames', () => {
    expect(FakeWebSocket.instances).toHaveLength(0);
    const received: ServerMessage[] = [];
    socket.messages$.subscribe((message) => received.push(message));

    socket.connect();
    socket.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.last.url).toBe(`ws://${location.host}/api/ws`);

    FakeWebSocket.last.open();
    expect(socket.connected()).toBe(true);
    FakeWebSocket.last.receive({
      type: 'hello',
      protocolVersion: SESSION_PROTOCOL_VERSION,
    });
    expect(received).toEqual([
      { type: 'hello', protocolVersion: SESSION_PROTOCOL_VERSION },
    ]);
  });

  it('does not send while disconnected', () => {
    expect(socket.send({ type: 'interrupt', sessionId: 's' })).toBe(false);
    socket.connect();
    expect(socket.send({ type: 'interrupt', sessionId: 's' })).toBe(false);
    FakeWebSocket.last.open();
    expect(socket.send({ type: 'interrupt', sessionId: 's' })).toBe(true);
    expect(FakeWebSocket.last.sent).toEqual([
      { type: 'interrupt', sessionId: 's' },
    ]);
  });

  it('reconnects with backoff and subscribes again', () => {
    socket.subscribe('s1');
    socket.subscribe('s2');
    socket.unsubscribe('s2');
    const first = FakeWebSocket.last;
    first.open();
    expect(first.sent).toEqual([{ type: 'subscribe', sessionId: 's1' }]);

    first.close();
    expect(socket.connected()).toBe(false);
    vi.advanceTimersByTime(RECONNECT_DELAYS[0] - 1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The second attempt fails as well: the delay grows.
    FakeWebSocket.last.close();
    vi.advanceTimersByTime(RECONNECT_DELAYS[1]);
    expect(FakeWebSocket.instances).toHaveLength(3);

    FakeWebSocket.last.open();
    expect(FakeWebSocket.last.sent).toEqual([
      { type: 'subscribe', sessionId: 's1' },
    ]);
  });

  it('connects again when the server stays silent (a dropped connection)', () => {
    const received: ServerMessage[] = [];
    socket.messages$.subscribe((message) => received.push(message));
    const changes: boolean[] = [];
    socket.connectedChanges$.subscribe((open) => changes.push(open));
    socket.subscribe('s1');
    const first = FakeWebSocket.last;
    first.open();
    // Heartbeats keep it: they reach no subscriber.
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(HEARTBEAT_MS);
      first.receive({ type: 'ping' });
    }
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(received).toEqual([]);
    expect(socket.connected()).toBe(true);
    // Silent: given up, and a new connection subscribes again.
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + HEARTBEAT_MS);
    expect(first.readyState).toBe(WebSocket.CLOSED);
    expect(socket.connected()).toBe(false);
    expect(changes).toEqual([true, false]);
    vi.advanceTimersByTime(RECONNECT_DELAYS[0]);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.open();
    expect(FakeWebSocket.last.sent).toEqual([
      { type: 'subscribe', sessionId: 's1' },
    ]);
    expect(changes).toEqual([true, false, true]);
  });

  it('checks the connection soon after the page comes back, then stops listening', () => {
    socket.connect();
    const first = FakeWebSocket.last;
    first.open();
    // Asleep longer than the timeout: no timer tick has noticed yet.
    vi.setSystemTime(Date.now() + HEARTBEAT_TIMEOUT_MS + 1);
    window.dispatchEvent(new Event('focus'));
    expect(first.readyState).toBe(WebSocket.OPEN);
    vi.advanceTimersByTime(1000);
    expect(first.readyState).toBe(WebSocket.CLOSED);
    expect(socket.connected()).toBe(false);
    vi.advanceTimersByTime(RECONNECT_DELAYS[0]);
    const second = FakeWebSocket.last;
    expect(second).not.toBe(first);
    second.open();
    second.close();
    vi.advanceTimersByTime(RECONNECT_DELAYS[0]);
    const third = FakeWebSocket.last;
    expect(FakeWebSocket.instances).toHaveLength(3);
    // The closed one's listeners are gone: the still connecting third one
    // is left alone.
    vi.setSystemTime(Date.now() + HEARTBEAT_TIMEOUT_MS + 1);
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(third.readyState).toBe(WebSocket.CONNECTING);
  });

  it('resubscribes from the position the subscriber reports', () => {
    let position: { logId: string; seq: number } | null = null;
    socket.subscribe('s1', () => position);
    FakeWebSocket.last.open();
    expect(FakeWebSocket.last.sent).toEqual([
      { type: 'subscribe', sessionId: 's1' },
    ]);
    position = { logId: 'log', seq: 7 };
    FakeWebSocket.last.close();
    vi.advanceTimersByTime(RECONNECT_DELAYS[0]);
    FakeWebSocket.last.open();
    expect(FakeWebSocket.last.sent).toEqual([
      { type: 'subscribe', sessionId: 's1', after: { logId: 'log', seq: 7 } },
    ]);
  });

  it('stops on an unknown protocol version', () => {
    socket.connect();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive({
      type: 'hello',
      protocolVersion: SESSION_PROTOCOL_VERSION + 1,
    });
    expect(socket.incompatible()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
