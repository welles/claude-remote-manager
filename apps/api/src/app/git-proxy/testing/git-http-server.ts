import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A request the fake GitHub received. */
export interface ReceivedGitRequest {
  method: string;
  path: string;
  authorization: string | null;
}

/**
 * A git smart HTTP server for tests, standing in for github.com: it serves
 * the bare repositories below `root` (`/<owner>/<repo>.git/...`) with
 * `git http-backend`, pushes included, and records every request. A
 * repository named in `private` answers 401 without credentials.
 */
export class GitHttpServer {
  readonly requests: ReceivedGitRequest[] = [];
  readonly private = new Set<string>();
  /** Answers instead of git for a path, e.g. a redirect. */
  intercept:
    | ((path: string) => { status: number; location?: string } | null)
    | null = null;
  private server: Server | null = null;

  constructor(private readonly root: string) {}

  get url(): string {
    const address = this.server?.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const authorization = request.headers.authorization ?? null;
      this.requests.push({
        method: request.method ?? 'GET',
        path: url.pathname,
        authorization,
      });
      const special = this.intercept?.(url.pathname);
      if (special) {
        response.writeHead(special.status, {
          ...(special.location ? { location: special.location } : {}),
        });
        response.end();
        return;
      }
      const name = /^\/([^/]+\/[^/]+?)(?:\.git)?\//.exec(url.pathname)?.[1];
      if (name && this.private.has(name) && !authorization) {
        response.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' });
        response.end();
        return;
      }
      this.cgi(request, url, (status, headers, body) => {
        response.writeHead(status, headers);
        response.end(body);
      });
    });
    await new Promise<void>((resolve) =>
      this.server?.listen(0, '127.0.0.1', resolve),
    );
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }

  private cgi(
    request: IncomingMessage,
    url: URL,
    done: (
      status: number,
      headers: Record<string, string>,
      body: Buffer,
    ) => void,
  ): void {
    const child = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: this.root,
        GIT_HTTP_EXPORT_ALL: '1',
        // Pushes need an authenticated user (or http.receivepack).
        REMOTE_USER: 'test',
        REQUEST_METHOD: request.method ?? 'GET',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        ...(request.headers['content-encoding']
          ? { HTTP_CONTENT_ENCODING: request.headers['content-encoding'] }
          : {}),
        ...(request.headers['git-protocol']
          ? { GIT_PROTOCOL: String(request.headers['git-protocol']) }
          : {}),
      },
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.pipe(child.stdin);
    child.on('close', () => {
      const output = Buffer.concat(chunks);
      let end = output.indexOf('\r\n\r\n');
      let skip = 4;
      if (end < 0) {
        end = output.indexOf('\n\n');
        skip = 2;
      }
      const head = output.subarray(0, end).toString('latin1');
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.split(/\r?\n/)) {
        const index = line.indexOf(':');
        if (index < 0) {
          continue;
        }
        const name = line.slice(0, index).trim().toLowerCase();
        const value = line.slice(index + 1).trim();
        if (name === 'status') {
          status = parseInt(value, 10);
        } else {
          headers[name] = value;
        }
      }
      done(status, headers, output.subarray(end + skip));
    });
  }
}
