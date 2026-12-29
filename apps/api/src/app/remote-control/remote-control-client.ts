import { Inject, Injectable } from '@nestjs/common';
import { AccountTokens } from './account-tokens';
import { RemoteControlError } from './remote-control-error';
import { sseFrames, type SseFrame } from './sse';

/** Nest token of the API's address (another one in tests). */
export const ANTHROPIC_API_URL = Symbol('ANTHROPIC_API_URL');

const SESSIONS_PATH = '/v1/code/sessions';
const REQUEST_TIMEOUT_MS = 30_000;
/** The stream sends a comment every 15 seconds or more often. */
const STREAM_IDLE_MS = 60_000;
/** Sessions of an account that are listed (the API's order: newest first). */
const LIST_LIMIT = 100;
/** Events per page of the history. */
export const EVENTS_PAGE_SIZE = 200;

export type JsonObject = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An event of a session as the API stores it. */
export interface RemoteRecord {
  sequence: number;
  createdAt: string | null;
  source: string | null;
  payload: JsonObject;
}

export interface RemoteRecordPage {
  /** Newest first. */
  records: RemoteRecord[];
  /** Cursor of the next (older) page. */
  next: string | null;
}

/** An event from an API answer or a stream frame; `null` for others. */
export function remoteRecord(value: unknown): RemoteRecord | null {
  if (!isRecord(value) || !isRecord(value['payload'])) {
    return null;
  }
  const sequence = Number(value['sequence_num']);
  if (!Number.isSafeInteger(sequence) || sequence <= 0) {
    return null;
  }
  const text = (field: string) =>
    typeof value[field] === 'string' ? (value[field] as string) : null;
  const createdAt = text('created_at');
  return {
    sequence,
    createdAt:
      createdAt && !Number.isNaN(Date.parse(createdAt)) ? createdAt : null,
    source: text('source'),
    payload: value['payload'],
  };
}

/**
 * Anthropic's API for Claude Code sessions on claude.ai, as Claude Code
 * itself and the Agent SDK's browser client use it. It is not documented:
 * answers are checked and problems told apart (see `RemoteControlProblem`),
 * and nothing else of the app depends on it.
 */
@Injectable()
export class RemoteControlClient {
  constructor(
    @Inject(ANTHROPIC_API_URL) private readonly baseUrl: string,
    private readonly tokens: AccountTokens,
  ) {}

  /** The account's sessions, as the API describes them. */
  async sessions(accountId: string): Promise<JsonObject[]> {
    const body = await this.json(accountId, `?limit=${LIST_LIMIT}`);
    if (!Array.isArray(body['data'])) {
      throw unsupported();
    }
    return body['data'].filter(isRecord);
  }

  /** A page of a session's events, the newest ones without `cursor`. */
  async events(
    accountId: string,
    sessionId: string,
    cursor: string | null = null,
  ): Promise<RemoteRecordPage> {
    const body = await this.json(
      accountId,
      `/${sessionId}/events?limit=${EVENTS_PAGE_SIZE}` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
    );
    if (!Array.isArray(body['data'])) {
      throw unsupported();
    }
    return {
      records: body['data']
        .map(remoteRecord)
        .filter((record) => record !== null),
      next:
        typeof body['next_cursor'] === 'string' ? body['next_cursor'] : null,
    };
  }

  /** Sends a user message; the session gets it when it is on turn. */
  async send(
    accountId: string,
    sessionId: string,
    message: { id: string; text: string },
  ): Promise<void> {
    const response = await this.request(accountId, `/${sessionId}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionId,
        events: [
          {
            payload: {
              type: 'user',
              uuid: message.id,
              session_id: sessionId,
              parent_tool_use_id: null,
              message: { role: 'user', content: message.text },
            },
          },
        ],
      }),
    });
    await response.body?.cancel();
  }

  /** The session's live events after `sequence`. */
  async *stream(
    accountId: string,
    sessionId: string,
    sequence: number,
    signal: AbortSignal,
  ): AsyncGenerator<SseFrame> {
    // Its own time limit only until the answer starts.
    const starting = new AbortController();
    const timer = setTimeout(() => starting.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.request(
        accountId,
        `/${sessionId}/events/stream?from_sequence_num=${sequence}`,
        {
          headers: { accept: 'text/event-stream' },
          signal: AbortSignal.any([signal, starting.signal]),
        },
      );
    } finally {
      clearTimeout(timer);
    }
    const type = response.headers.get('content-type') ?? '';
    if (!response.body || !type.startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw unsupported();
    }
    yield* sseFrames(response.body, STREAM_IDLE_MS);
  }

  private async json(accountId: string, path: string): Promise<JsonObject> {
    const response = await this.request(accountId, path);
    let content: string;
    try {
      content = await response.text();
    } catch {
      throw unreachable();
    }
    let body: unknown;
    try {
      body = JSON.parse(content);
    } catch {
      throw unsupported();
    }
    if (!isRecord(body)) {
      throw unsupported();
    }
    return body;
  }

  /** An accepted answer; with a renewed token if the first one was refused. */
  private async request(
    accountId: string,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const token = await this.tokens.get(accountId);
    let response = await this.fetch(path, init, token);
    if (response.status === 401) {
      await response.body?.cancel();
      const renewed = await this.tokens.get(accountId, token);
      response = await this.fetch(path, init, renewed);
    }
    if (response.ok) {
      return response;
    }
    throw await refusal(response);
  }

  private async fetch(
    path: string,
    init: RequestInit,
    token: string,
  ): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}${SESSIONS_PATH}${path}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...init,
        // The token goes to this address only.
        redirect: 'error',
        headers: {
          ...init.headers,
          authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
        },
      });
    } catch {
      throw unreachable();
    }
  }
}

function unreachable(): RemoteControlError {
  return new RemoteControlError(
    'unreachable',
    'Anthropic’s server could not be reached.',
  );
}

function unsupported(): RemoteControlError {
  return new RemoteControlError(
    'unsupported',
    'Anthropic’s answer has a form this app does not know. Remote Control may have changed.',
  );
}

/** Describes a refused request, with the API's own reason if it gives one. */
async function refusal(response: Response): Promise<RemoteControlError> {
  let reason = '';
  try {
    const body: unknown = JSON.parse((await response.text()).slice(0, 10_000));
    const error = isRecord(body) ? body['error'] : null;
    if (isRecord(error) && typeof error['message'] === 'string') {
      reason = error['message'].replace(/\s+/g, ' ').trim().slice(0, 300);
    }
  } catch {
    // No reason then.
  }
  const { status } = response;
  const detail = reason ? `: ${reason}` : '.';
  if (status === 401) {
    return new RemoteControlError(
      'login',
      `Anthropic did not accept the login${detail}`,
      status,
    );
  }
  if (status === 429 || status >= 500) {
    return new RemoteControlError(
      'unreachable',
      `Anthropic’s server answered with status ${status}${detail}`,
      status,
    );
  }
  return new RemoteControlError(
    'refused',
    `Anthropic refused the request (${status})${detail}`,
    status,
  );
}
