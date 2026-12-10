import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import http from 'node:http';
import https from 'node:https';
import { pipeline, Readable } from 'node:stream';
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
    if (parsed.kind === 'rpc' && push) {
      // git never compresses a push; reading one compressed would mean
      // inflating whatever a session sends.
      if (request.headers['content-encoding'] !== undefined) {
        request.resume();
        this.plain(response, 415, 'Compressed pushes are not supported');
        return;
      }
      const head = await this.readPushHead(request, response);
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
        head.rest.on('error', () => undefined);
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
    } else if (parsed.kind === 'rpc') {
      body = request;
    }
    await this.forward(request, response, parsed, access.token, body, push);
  }

  /**
   * Reads the command section of a push; `null` (and an answer sent) when
   * it is malformed, too large or the request ended early. `rest` is the
   * whole request again, from its first byte. A push without commands is
   * only git's probe: exactly a flush packet, nothing after it.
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
      if (head.commands.length === 0) {
        const more = size > head.length || !(await iterator.next()).done;
        if (more) {
          this.plain(
            response,
            400,
            'Not a push this proxy understands: data after an empty command list',
          );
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
    if (head.commands.length === 0) {
      return { head, rest: Readable.from([first]) };
    }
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

  /**
   * Passes the request on to GitHub and the answer back, streamed both
   * ways (node's http client: no timeouts of its own, so large and slow
   * pushes and fetches finish).
   */
  private forward(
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
    // A fetch's body is passed on as git compressed it (pushes never are).
    const encoding = request.headers['content-encoding'];
    if (body && !push && typeof encoding === 'string') {
      headers['content-encoding'] = encoding;
    }
    if (token) {
      headers['authorization'] =
        `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    }
    const target = new URL(
      `${this.upstream}/${parsed.fullName}.git/${parsed.upstreamPath}`,
    );
    const client = target.protocol === 'https:' ? https : http;
    return new Promise<void>((resolve) => {
      const upstreamRequest = client.request(
        target,
        { method: parsed.kind === 'rpc' ? 'POST' : 'GET', headers },
        (upstream) => {
          const status = upstream.statusCode ?? 502;
          const refused = this.refusedAnswer(
            parsed,
            status,
            upstream.headers.location,
            token,
          );
          if (refused) {
            upstream.resume();
            this.plain(response, 404, refused);
            resolve();
            return;
          }
          response.status(status);
          for (const name of FORWARDED_RESPONSE_HEADERS) {
            const value = upstream.headers[name];
            if (value !== undefined) {
              response.setHeader(name, value);
            }
          }
          pipeline(upstream, response, () => resolve());
          if (push && parsed.kind === 'rpc' && status < 300) {
            this.logger.log(`Proxied a push to ${parsed.fullName}`);
          }
        },
      );
      upstreamRequest.on('error', (error) => {
        this.logger.warn(
          `GitHub could not be reached for ${parsed.fullName}: ${errorText(error)}`,
        );
        if (!response.headersSent) {
          this.plain(response, 502, 'GitHub is not reachable');
        } else {
          response.destroy();
        }
        resolve();
      });
      response.on('close', () => {
        if (!response.writableFinished) {
          upstreamRequest.destroy();
        }
      });
      if (body) {
        pipeline(body, upstreamRequest, (error) => {
          if (error) {
            upstreamRequest.destroy(error);
          }
        });
      } else {
        upstreamRequest.end();
      }
    });
  }

  /**
   * The message for answers git must not get as they are: a redirect
   * (renamed or moved repository; the new name may not be the session's)
   * or a request for credentials (git would prompt). `null` otherwise.
   */
  private refusedAnswer(
    parsed: GitRequest,
    status: number,
    location: string | undefined,
    token: string | null,
  ): string | null {
    if (status >= 300 && status < 400) {
      const moved = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\//.exec(
        location ?? '',
      )?.[1];
      return moved
        ? `GitHub moved ${parsed.fullName} to ${moved}; set the remote to https://github.com/${moved}.git`
        : `GitHub redirects ${parsed.fullName} elsewhere; check the remote's URL`;
    }
    if (status === 401) {
      return token
        ? `GitHub refused the session manager's token for ${parsed.fullName}; try again`
        : `${parsed.fullName} was not found or is not public, and it is not a repository of this session`;
    }
    return null;
  }

  private plain(response: Response, status: number, message: string): void {
    response.status(status);
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.end(`${message}\n`);
  }
}
