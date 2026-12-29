import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JsonObject } from '../remote-control-client';

export const FAKE_SESSION = 'cse_01Fake';

/** A session as Anthropic's API lists it (shortened). */
export function remoteRow(overrides: JsonObject = {}): JsonObject {
  return {
    id: FAKE_SESSION,
    title: 'Game server',
    environment_kind: 'bridge',
    status: 'active',
    connection_status: 'connected',
    worker_status: 'idle',
    status_line: 'Waits for the next step',
    last_event_at: '2026-12-29T18:51:49.757623Z',
    created_at: '2026-12-29T16:58:17.952706Z',
    config: {
      model: 'claude-opus-5-6',
      sources: [{ type: 'git', url: 'https://github.com/acme/game.git' }],
    },
    external_metadata: {
      model: 'claude-opus-5-6',
      context_usage: { used_tokens: 1000, max_tokens: 200_000 },
      current_branches: { 'acme/game': 'main' },
    },
    ...overrides,
  };
}

/** Anthropic's session API over HTTP, as far as the app uses it. */
export class FakeAnthropic {
  token = 'token-1';
  rows: JsonObject[] = [remoteRow()];
  /** Oldest first; the index is the sequence number minus one. */
  readonly events: { payload: JsonObject; source: string }[] = [];
  pageSize = 100;
  readonly requests: { method: string; url: string; token: string }[] = [];
  readonly sent: JsonObject[] = [];
  /** Answers every request with this status, when set. */
  failWith: number | null = null;
  private readonly streams = new Set<ServerResponse>();
  private readonly server: Server;

  constructor() {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    );
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.dropStreams();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  get openStreams(): number {
    return this.streams.size;
  }

  /** Stores an event and sends it to the open streams. */
  add(payload: JsonObject, source = 'worker'): void {
    this.events.push({ payload, source });
    this.frame('client_event', this.record(this.events.length));
  }

  frame(event: string, data: unknown): void {
    for (const stream of this.streams) {
      stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  }

  dropStreams(): void {
    for (const stream of this.streams) {
      stream.destroy();
    }
    this.streams.clear();
  }

  private record(sequence: number): JsonObject {
    const { payload, source } = this.events[sequence - 1];
    return {
      event_id: `event-${sequence}`,
      sequence_num: String(sequence),
      source,
      payload,
      created_at: '2026-12-29T19:14:12.383786Z',
    };
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://fake');
    const token = (request.headers.authorization ?? '').replace('Bearer ', '');
    this.requests.push({
      method: request.method ?? '',
      url: request.url ?? '',
      token,
    });
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (this.failWith) {
      return json(this.failWith, { error: { message: 'Not today' } });
    }
    if (token !== this.token) {
      return json(401, { error: { message: 'Bad token' } });
    }
    const base = '/v1/code/sessions';
    if (url.pathname === base) {
      return json(200, { data: this.rows });
    }
    if (url.pathname === `${base}/${FAKE_SESSION}/events/stream`) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(':keepalive\n\n');
      this.streams.add(response);
      response.on('close', () => this.streams.delete(response));
      const from = Number(url.searchParams.get('from_sequence_num'));
      for (let at = from + 1; at <= this.events.length; at++) {
        response.write(
          `event: client_event\ndata: ${JSON.stringify(this.record(at))}\n\n`,
        );
      }
      return;
    }
    if (url.pathname === `${base}/${FAKE_SESSION}/events`) {
      if (request.method === 'POST') {
        let body = '';
        for await (const chunk of request) {
          body += chunk;
        }
        const message = JSON.parse(body) as {
          events: { payload: JsonObject }[];
        };
        this.sent.push(message as unknown as JsonObject);
        json(200, {});
        this.add(message.events[0].payload, 'client');
        return;
      }
      // The cursor: the newest sequence number of the page.
      const newest = Number(
        url.searchParams.get('cursor') ?? this.events.length,
      );
      const data: JsonObject[] = [];
      for (let at = newest; at > 0 && data.length < this.pageSize; at--) {
        data.push(this.record(at));
      }
      const rest = newest - data.length;
      return json(200, { data, next_cursor: rest > 0 ? String(rest) : null });
    }
    return json(404, { error: { message: 'Unknown' } });
  }
}
