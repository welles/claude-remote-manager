import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { SessionGitHubTokensService } from '../sessions/session-github-tokens.service';
import {
  MAX_COMMANDS_BYTES,
  parsePushRequest,
  PushProtocolError,
  pushRefusal,
  refusalReport,
  type PushRequestHead,
} from './receive-pack';

/** Where the proxy is mounted (Express path, outside Nest's routes). */
export const GIT_PROXY_PATH = '/api/git';
/** The host part of its paths: `/api/git/github.com/<owner>/<repo>/…`. */
export const GIT_PROXY_HOST = 'github.com';

type GitService = 'git-upload-pack' | 'git-receive-pack';

/** A request git makes in the smart HTTP protocol. */
interface GitRequest {
  fullName: string;
  service: GitService;
  /** `info/refs` (discovery) or the service's POST. */
  kind: 'refs' | 'rpc';
  /** Path below the repository, with query, for GitHub. */
  upstreamPath: string;
}

/** The request headers passed on to GitHub. */
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'git-protocol',
  'user-agent',
];
/** The response headers passed back to git. */
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'expires',
  'pragma',
];

/**
 * Parses a request path below {@link GIT_PROXY_PATH}, `null` when it is
 * not one of git's smart HTTP requests.
 */
export function gitRequest(
  method: string,
  path: string,
  query: Record<string, unknown>,
): GitRequest | null {
  const match =
    /^\/github\.com\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
      path,
    );
  if (!match || match[2] === '.' || match[2] === '..') {
    return null;
  }
  const fullName = `${match[1]}/${match[2]}`;
  if (match[3] === 'info/refs') {
    const service = query['service'];
    if (
      method !== 'GET' ||
      (service !== 'git-upload-pack' && service !== 'git-receive-pack')
    ) {
      return null;
    }
    return {
      fullName,
      service,
      kind: 'refs',
      upstreamPath: `info/refs?service=${service}`,
    };
  }
  if (method !== 'POST') {
    return null;
  }
  return {
    fullName,
    service: match[3] as GitService,
    kind: 'rpc',
    upstreamPath: match[3],
  };
}

function errorText(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'object' && response !== null) {
      const message = (response as { message?: unknown }).message;
      if (typeof message === 'string') {
        return message;
      }
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The git proxy of session processes in the container: their `git` talks
 * to GitHub only through it (`url.<proxy>.insteadOf https://github.com/`,
 * authenticated with the process token, see `SessionAgentSupport`), and
 * never holds a GitHub token itself. The proxy passes git's smart HTTP
 * protocol through with an installation token it keeps (see
 * `SessionGitHubTokensService.gitAccess`):
 * - fetches of the session's repositories with a read token; of other
 *   repositories without a token (public ones, as git would anyway);
 * - pushes only to the session's repositories, and only when every ref
 *   they update is a session branch of that repository, created, updated
 *   or forced (never deleted), no tags: it reads the commands at the start
 *   of the request before anything reaches GitHub, and refuses the whole
 *   push otherwise with a report git shows per ref.
 * With no token in the session, it can neither push elsewhere nor use the
 * GitHub API with write access (merging, deleting branches, releases).
 */
@Injectable()
export class GitProxy {
  private readonly logger = new Logger(GitProxy.name);
  /** GitHub's git host; replaced in tests. */
  upstream = 'https://github.com';

  constructor(private readonly tokens: SessionGitHubTokensService) {}

  async handle(request: Request, response: Response): Promise<void> {
    const parsed = gitRequest(
      request.method,
      request.path,
      request.query as Record<string, unknown>,
    );
    if (!parsed) {
      this.plain(response, 404, 'Not a git request this proxy serves');
      return;
    }
    const push = parsed.service === 'git-receive-pack';
    let access;
    try {
      access = await this.tokens.gitAccess(
        request.headers.authorization,
        parsed.fullName,
        push,
      );
    } catch (error) {
      // Never 401: git would ask for credentials instead of showing why.
      const status = error instanceof HttpException ? error.getStatus() : 502;
      this.plain(response, status === 401 ? 403 : status, errorText(error));
      return;
    }
    let body: Readable | null = null;
    if (parsed.kind === 'rpc') {
      const source =
        request.headers['content-encoding'] === 'gzip' && push
          ? request.pipe(createGunzip())
          : request;
      if (push) {
        const head = await this.readPushHead(source, response);
        if (!head) {
          return;
        }
        const reasons = new Map<string, string>();
        for (const command of head.head.commands) {
          const reason = pushRefusal(command, access.branches);
          if (reason) {
            reasons.set(command.ref, reason);
          }
        }
        if (reasons.size > 0) {
          this.logger.warn(
            `Refused a push of session ${access.sessionId} to ${parsed.fullName}: ${[...reasons].map(([ref, reason]) => `${ref} (${reason})`).join(', ')}`,
          );
          // The pack is not needed; read it to the end so git gets the
          // answer instead of a broken connection.
          head.rest.resume();
          response.status(200);
          response.setHeader(
            'content-type',
            'application/x-git-receive-pack-result',
          );
          response.setHeader('cache-control', 'no-cache');
          response.end(
            refusalReport(
              head.head,
              reasons,
              `The session manager refused this push: ${[...new Set(reasons.values())].join('; ')}.`,
            ),
          );
          return;
        }
        body = head.rest;
      } else {
        body = source;
      }
    }
    await this.forward(request, response, parsed, access.token, body, push);
  }

  /**
   * Reads the command section of a push; `null` (and an answer sent) when
   * it is malformed, too large or the request ended early. `rest` is the
   * whole request again, from its first byte.
   */
  private async readPushHead(
    source: Readable,
    response: Response,
  ): Promise<{ head: PushRequestHead; rest: Readable } | null> {
    const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    const chunks: Buffer[] = [];
    let size = 0;
    let head: PushRequestHead | null = null;
    try {
      while (!head) {
        const next = await iterator.next();
        if (next.done) {
          this.plain(response, 400, 'The push request ended early');
          return null;
        }
        chunks.push(next.value);
        size += next.value.length;
        head = parsePushRequest(Buffer.concat(chunks));
        if (!head && size > MAX_COMMANDS_BYTES) {
          this.plain(response, 413, 'Too many refs in one push');
          return null;
        }
      }
    } catch (error) {
      this.plain(
        response,
        400,
        error instanceof PushProtocolError
          ? `Not a push this proxy understands: ${error.message}`
          : errorText(error),
      );
      return null;
    }
    const first = Buffer.concat(chunks);
    async function* all(): AsyncGenerator<Buffer> {
      yield first;
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          return;
        }
        yield next.value;
      }
    }
    return { head, rest: Readable.from(all()) };
  }

  private async forward(
    request: Request,
    response: Response,
    parsed: GitRequest,
    token: string | null,
    body: Readable | null,
    push: boolean,
  ): Promise<void> {
    const headers: Record<string, string> = {
      // Answers are passed through as they come, never re-encoded.
      'accept-encoding': 'identity',
    };
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string') {
        headers[name] = value;
      }
    }
    // A fetch's body is passed on as git compressed it; a push's was
    // decompressed to read its commands.
    const encoding = request.headers['content-encoding'];
    if (body && !push && typeof encoding === 'string') {
      headers['content-encoding'] = encoding;
    }
    if (token) {
      headers['authorization'] =
        `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    }
    const abort = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) {
        abort.abort();
      }
    });
    let upstream: globalThis.Response;
    try {
      upstream = await fetch(
        `${this.upstream}/${parsed.fullName}.git/${parsed.upstreamPath}`,
        {
          method: parsed.kind === 'rpc' ? 'POST' : 'GET',
          headers,
          ...(body
            ? {
                body: Readable.toWeb(body) as ReadableStream<Uint8Array>,
                duplex: 'half',
              }
            : {}),
          redirect: 'manual',
          signal: abort.signal,
        } as RequestInit,
      );
    } catch (error) {
      this.logger.warn(
        `GitHub could not be reached for ${parsed.fullName}: ${errorText(error)}`,
      );
      if (!response.headersSent) {
        this.plain(response, 502, 'GitHub is not reachable');
      }
      return;
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      // A renamed or moved repository: git would get a redirect it cannot
      // follow here (the new name may not be the session's).
      const location = upstream.headers.get('location') ?? '';
      const moved = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\//.exec(
        location,
      )?.[1];
      await upstream.body?.cancel().catch(() => undefined);
      this.plain(
        response,
        404,
        moved
          ? `GitHub moved ${parsed.fullName} to ${moved}; set the remote to https://github.com/${moved}.git`
          : `GitHub redirects ${parsed.fullName} elsewhere; check the remote's URL`,
      );
      return;
    }
    if (upstream.status === 401) {
      // Without a token (not a repository of the session) GitHub asks for
      // credentials; git must not.
      await upstream.body?.cancel().catch(() => undefined);
      this.plain(
        response,
        404,
        `${parsed.fullName} was not found or is not public, and it is not a repository of this session`,
      );
      return;
    }
    response.status(upstream.status);
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) {
        response.setHeader(name, value);
      }
    }
    if (!upstream.body) {
      response.end();
      return;
    }
    const stream = Readable.fromWeb(
      upstream.body as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    stream.on('error', () => response.destroy());
    stream.pipe(response);
    if (push && upstream.ok) {
      this.logger.log(`Proxied a push to ${parsed.fullName}`);
    }
  }

  private plain(response: Response, status: number, message: string): void {
    response.status(status);
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.end(`${message}\n`);
  }
}
