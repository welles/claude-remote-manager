import {
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { get as httpGet, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import serveStatic from 'serve-static';
import {
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
  WebFiles,
} from './web-files';

/** Two builds' index.html: same size, other entry files. */
const indexOf = (hash: string) =>
  `<!doctype html><html><head><link rel="stylesheet" href="styles-${hash}.css"></head>` +
  `<body><app-root></app-root><script src="main-${hash}.js" type="module"></script></body></html>`;

/** Writes a build like the Nix store has it: every file dated 1970. */
function writeBuild(root: string, hash: string): void {
  writeFileSync(join(root, 'index.html'), indexOf(hash));
  writeFileSync(join(root, `main-${hash}.js`), 'console.log(1);');
  for (const name of ['index.html', `main-${hash}.js`]) {
    utimesSync(join(root, name), 1, 1);
  }
}

interface Answer {
  status: number;
  header: (name: string) => string | undefined;
  body: string;
}

/** A GET like a browser's revalidation (fetch adds `Cache-Control: no-cache`). */
function get(
  url: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    httpGet(url, { headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          header: (name) => response.headers[name] as string | undefined,
          body,
        }),
      );
    }).on('error', reject);
  });
}

describe('WebFiles', () => {
  let root: string;
  let server: Server;
  let base: string;

  /** Serves `root` like AppModule does (static files and the app's routes). */
  function serve(files: WebFiles): Promise<void> {
    const app = express();
    app.use(
      serveStatic(root, {
        lastModified: false,
        setHeaders: files.setHeaders,
      }),
    );
    // As @nestjs/serve-static renders the app's routes.
    app.get('/sessions/{*path}', (_request, response) => {
      const index = join(root, 'index.html');
      files.setHeaders(response, index, statSync(index));
      response.sendFile(index);
    });
    return new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'web-files-'));
  });

  afterEach(async () => {
    await new Promise((resolve) => server?.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['/', '/index.html', '/sessions/abc'])(
    'serves the new index.html at %s although size and date stayed the same',
    async (path) => {
      writeBuild(root, 'AAAAAAAA');
      // Separate instances: a new build is a new server process.
      await serve(new WebFiles(root));
      const first = await get(base + path);
      expect(first.status).toBe(200);
      expect(first.header('cache-control')).toBe(REVALIDATE_CACHE_CONTROL);
      const etag = first.header('etag') ?? '';
      expect(etag).toMatch(/^"[\w-]+"$/);

      // Unchanged: a cheap 304.
      const again = await get(base + path, { 'If-None-Match': etag });
      expect(again.status).toBe(304);

      await new Promise((resolve) => server.close(resolve));
      writeBuild(root, 'BBBBBBBB');
      await serve(new WebFiles(root));
      const next = await get(base + path, {
        'If-None-Match': etag,
        'If-Modified-Since': new Date(1000).toUTCString(),
      });
      expect(next.status).toBe(200);
      expect(next.body).toContain('main-BBBBBBBB.js');
      expect(next.header('etag')).not.toBe(etag);
    },
  );

  it('caches hashed files for good', async () => {
    writeBuild(root, 'AAAAAAAA');
    await serve(new WebFiles(root));
    const response = await get(`${base}/main-AAAAAAAA.js`);
    expect(response.status).toBe(200);
    expect(response.header('cache-control')).toBe(IMMUTABLE_CACHE_CONTROL);
  });

  it('reports the build it serves and notices a rebuild in place', () => {
    writeBuild(root, 'AAAAAAAA');
    const files = new WebFiles(root);
    expect(files.currentBuild()).toBe('main-AAAAAAAA.js styles-AAAAAAAA.css');
    writeFileSync(join(root, 'index.html'), indexOf('CCCCCCCC'));
    expect(files.currentBuild()).toBe('main-CCCCCCCC.js styles-CCCCCCCC.css');
  });

  it('reports no build without a web app or with an unhashed one', () => {
    expect(new WebFiles(null).currentBuild()).toBeNull();
    expect(new WebFiles(root).currentBuild()).toBeNull();
    writeFileSync(
      join(root, 'index.html'),
      '<script src="main.js" type="module"></script>',
    );
    expect(new WebFiles(root).currentBuild()).toBeNull();
  });
});
