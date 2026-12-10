import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import express from 'express';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { SessionGitHubTokensService } from '../sessions/session-github-tokens.service';
import {
  commitFile,
  createOrigin,
  git,
  gitSandbox,
} from '../git/testing/git-fixtures';
import { GitProxy, GIT_PROXY_PATH, gitRequest } from './git-proxy';
import { GitHttpServer } from './testing/git-http-server';

const SESSION_TOKEN = 'crm_session';
const BRANCH = 'claude/s';

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

describe('GitProxy', () => {
  let sandbox: ReturnType<typeof gitSandbox>;
  let upstream: GitHttpServer;
  let server: Server;
  let proxyUrl: string;
  let access: jest.Mock;

  /** git as a session runs it: GitHub through the proxy, no token. */
  const run = (
    cwd: string,
    args: string[],
    token = SESSION_TOKEN,
  ): Promise<GitResult> =>
    new Promise((resolve) => {
      execFile(
        'git',
        args,
        {
          cwd,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_COUNT: '4',
            GIT_CONFIG_KEY_0: `url.${proxyUrl}github.com/.insteadOf`,
            GIT_CONFIG_VALUE_0: 'https://github.com/',
            GIT_CONFIG_KEY_1: `http.${proxyUrl}.extraHeader`,
            GIT_CONFIG_VALUE_1: `Authorization: Bearer ${token}`,
            GIT_CONFIG_KEY_2: `credential.${proxyUrl}.helper`,
            GIT_CONFIG_VALUE_2: '',
            GIT_CONFIG_KEY_3: `url.${proxyUrl}github.com/.insteadOf`,
            GIT_CONFIG_VALUE_3: 'git@github.com:',
          },
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number((error as { code?: number }).code ?? 1) : 0,
            stdout,
            stderr,
          }),
      );
    });

  /** A bare repository `owner/name` on the fake GitHub, with `main`. */
  const remote = async (name: string): Promise<string> => {
    const work = join(sandbox.dir, 'work', name);
    await createOrigin(work);
    const bare = join(sandbox.dir, 'github', `${name}.git`);
    await git(sandbox.dir, 'clone', '--quiet', '--bare', work, bare);
    return bare;
  };

  const clone = async (name: string, target: string) => {
    const result = await run(sandbox.dir, [
      'clone',
      '--quiet',
      `https://github.com/${name}.git`,
      target,
    ]);
    expect(result).toMatchObject({ code: 0 });
    return join(sandbox.dir, target);
  };

  const pushes = () =>
    upstream.requests.filter(
      (request) =>
        request.method === 'POST' && request.path.endsWith('/git-receive-pack'),
    );

  beforeEach(async () => {
    sandbox = gitSandbox('crm-git-proxy-');
    upstream = new GitHttpServer(join(sandbox.dir, 'github'));
    await upstream.start();
    access = jest.fn(
      async (
        authorization: string | undefined,
        fullName: string,
        push: boolean,
      ) => {
        if (authorization !== `Bearer ${SESSION_TOKEN}`) {
          throw new UnauthorizedException('Unknown or expired session token');
        }
        if (fullName.toLowerCase() === 'alice/app') {
          return {
            sessionId: 's',
            token: push ? 'tok-write' : 'tok-read',
            branches: [BRANCH],
          };
        }
        if (push) {
          throw new ForbiddenException(
            `${fullName} is not a GitHub repository of this session`,
          );
        }
        return { sessionId: 's', token: null, branches: [] };
      },
    );
    const proxy = new GitProxy({
      gitAccess: access,
    } as unknown as SessionGitHubTokensService);
    proxy.upstream = upstream.url;
    const app = express();
    app.use(GIT_PROXY_PATH, (request, response, next) => {
      proxy.handle(request, response).catch(next);
    });
    server = await new Promise<Server>((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    proxyUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${GIT_PROXY_PATH}/`;
    await remote('alice/app');
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await upstream.stop();
    sandbox.cleanup();
  });

  it('fetches with a read token that git never sees', async () => {
    const work = await clone('alice/app', 'app');
    expect(await git(work, 'log', '--format=%s')).toBe('Initial commit');
    const basic = `Basic ${Buffer.from('x-access-token:tok-read').toString('base64')}`;
    expect(upstream.requests.length).toBeGreaterThan(0);
    for (const request of upstream.requests) {
      expect(request.authorization).toBe(basic);
    }
    // The remote stays github.com in the clone.
    expect(await git(work, 'config', 'remote.origin.url')).toBe(
      'https://github.com/alice/app.git',
    );
  });

  it('pushes the session branch, also forced, with the write token', async () => {
    const work = await clone('alice/app', 'app');
    await git(work, 'switch', '--quiet', '-c', BRANCH);
    const first = await commitFile(work, 'a.txt', 'a');
    expect(
      await run(work, ['push', '--quiet', '-u', 'origin', 'HEAD']),
    ).toMatchObject({
      code: 0,
    });
    await git(work, 'commit', '--quiet', '--amend', '-m', 'Amended');
    const forced = await run(work, [
      'push',
      '--quiet',
      '--force',
      'origin',
      'HEAD',
    ]);
    expect(forced).toMatchObject({ code: 0 });
    const bare = join(sandbox.dir, 'github', 'alice/app.git');
    const pushed = await git(bare, 'rev-parse', `refs/heads/${BRANCH}`);
    expect(pushed).not.toBe(first);
    expect(pushed).toBe(await git(work, 'rev-parse', 'HEAD'));
    expect(pushes().map((request) => request.authorization)).toEqual([
      `Basic ${Buffer.from('x-access-token:tok-write').toString('base64')}`,
      `Basic ${Buffer.from('x-access-token:tok-write').toString('base64')}`,
    ]);
  });

  it('pushes more than http.postBuffer (git probes first)', async () => {
    const work = await clone('alice/app', 'app');
    await git(work, 'switch', '--quiet', '-c', BRANCH);
    writeFileSync(join(work, 'big.bin'), randomBytes(256 * 1024));
    await git(work, 'add', 'big.bin');
    await git(work, 'commit', '--quiet', '-m', 'Big');
    const result = await run(work, [
      '-c',
      'http.postBuffer=4096',
      'push',
      '--quiet',
      'origin',
      'HEAD',
    ]);
    expect(result).toMatchObject({ code: 0 });
    expect(
      await git(
        join(sandbox.dir, 'github', 'alice/app.git'),
        'rev-parse',
        `refs/heads/${BRANCH}`,
      ),
    ).toBe(await git(work, 'rev-parse', 'HEAD'));
  });

  it('refuses other branches, tags and deletes before GitHub sees them', async () => {
    const work = await clone('alice/app', 'app');
    const bare = join(sandbox.dir, 'github', 'alice/app.git');
    const main = await git(bare, 'rev-parse', 'refs/heads/main');
    await commitFile(work, 'b.txt', 'b');

    const toMain = await run(work, ['push', 'origin', 'HEAD:main']);
    expect(toMain.code).not.toBe(0);
    expect(toMain.stderr).toContain('[remote rejected]');
    expect(toMain.stderr).toContain(
      `only the session branch (${BRANCH}) can be pushed`,
    );
    expect(toMain.stderr).toContain('The session manager refused this push');

    // A mixed push is refused as a whole.
    const mixed = await run(work, [
      'push',
      'origin',
      `HEAD:${BRANCH}`,
      'HEAD:other',
    ]);
    expect(mixed.code).not.toBe(0);
    expect(mixed.stderr).toContain('refused with the other refs of this push');

    await git(work, 'tag', 'v1');
    const tag = await run(work, ['push', 'origin', 'v1']);
    expect(tag.stderr).toContain('tags cannot be pushed from a session');

    await git(bare, 'branch', BRANCH, 'main');
    const deletion = await run(work, ['push', 'origin', '--delete', BRANCH]);
    expect(deletion.stderr).toContain('cannot be deleted from a session');

    expect(pushes()).toEqual([]);
    expect(await git(bare, 'rev-parse', 'refs/heads/main')).toBe(main);
    expect(await git(bare, 'tag')).toBe('');
    expect(await git(bare, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(main);
  });

  it('fetches other repositories without a token and never pushes to them', async () => {
    await remote('bob/public');
    const work = await clone('bob/public', 'public');
    expect(
      upstream.requests
        .filter((request) => request.path.startsWith('/bob/'))
        .every((request) => request.authorization === null),
    ).toBe(true);
    await commitFile(work, 'c.txt', 'c');
    const push = await run(work, ['push', 'origin', 'HEAD:main']);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain('403');
    // A private one is not found, without asking for credentials.
    await remote('bob/secret');
    upstream.private.add('bob/secret');
    const hidden = await run(sandbox.dir, [
      'clone',
      'https://github.com/bob/secret.git',
      'secret',
    ]);
    expect(hidden.code).not.toBe(0);
    expect(hidden.stderr).not.toMatch(/Username|terminal prompts/);
  });

  it('refuses an unknown process token without a credentials prompt', async () => {
    const result = await run(
      sandbox.dir,
      ['ls-remote', 'https://github.com/alice/app.git'],
      'crm_wrong',
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('403');
    expect(result.stderr).not.toMatch(/Username|terminal prompts/);
    expect(upstream.requests).toEqual([]);
  });

  it('says where a moved repository went', async () => {
    upstream.intercept = (path) =>
      path.startsWith('/alice/old')
        ? {
            status: 301,
            location:
              'https://github.com/alice/app.git/info/refs?service=git-upload-pack',
          }
        : null;
    const result = await run(sandbox.dir, [
      'ls-remote',
      'https://github.com/alice/old.git',
    ]);
    expect(result.code).not.toBe(0);
  });

  /** A raw request to the proxy, as a session process could send it. */
  const raw = (
    path: string,
    body: Buffer,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${proxyUrl}github.com/alice/app.git/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${SESSION_TOKEN}`,
        'content-type': 'application/x-git-receive-pack-request',
        ...headers,
      },
      body: new Uint8Array(body),
    });
  const command = (ref: string) => {
    const line = `${'a'.repeat(40)} ${'b'.repeat(40)} ${ref}\0report-status\n`;
    return Buffer.from(
      `${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`,
    );
  };

  it('refuses compressed pushes and a probe with more after it', async () => {
    const gzip = await raw(
      'git-receive-pack',
      gzipSync(command(`refs/heads/${BRANCH}`)),
      {
        'content-encoding': 'gzip',
      },
    );
    expect(gzip.status).toBe(415);
    const probe = await raw(
      'git-receive-pack',
      Buffer.concat([Buffer.from('0000'), Buffer.from('PACK')]),
    );
    expect(probe.status).toBe(400);
    expect(pushes()).toEqual([]);
  });

  it('survives a refused push whose client goes away', async () => {
    await new Promise<void>((resolve) => {
      const url = new URL(
        `${proxyUrl}github.com/alice/app.git/git-receive-pack`,
      );
      const request = httpRequest(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${SESSION_TOKEN}`,
          'content-type': 'application/x-git-receive-pack-request',
        },
      });
      request.on('error', () => resolve());
      request.on('response', (response) => {
        response.resume();
        request.destroy();
        resolve();
      });
      request.write(command('refs/heads/main'));
      request.write(Buffer.from('PACK partial'));
      setTimeout(() => {
        request.destroy();
        resolve();
      }, 200);
    });
    // Still serving.
    const work = await clone('alice/app', 'app');
    expect(await git(work, 'log', '--format=%s')).toBe('Initial commit');
  });

  it('passes atomic pushes with push options and SSH remotes through', async () => {
    const bare = join(sandbox.dir, 'github', 'alice/app.git');
    await git(bare, 'config', 'receive.advertisePushOptions', 'true');
    const result = await run(sandbox.dir, [
      'clone',
      '--quiet',
      'git@github.com:alice/app',
      'ssh-app',
    ]);
    expect(result).toMatchObject({ code: 0 });
    const work = join(sandbox.dir, 'ssh-app');
    await commitFile(work, 'd.txt', 'd');
    const push = await run(work, [
      'push',
      '--quiet',
      '--atomic',
      '-o',
      'ci.skip',
      'origin',
      `HEAD:${BRANCH}`,
    ]);
    expect(push).toMatchObject({ code: 0 });
    expect(await git(bare, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(
      await git(work, 'rev-parse', 'HEAD'),
    );
    const listed = await run(sandbox.dir, [
      'ls-remote',
      'https://github.com/alice/app',
    ]);
    expect(listed.stdout).toContain(`refs/heads/${BRANCH}`);
  });

  describe('gitRequest', () => {
    it('accepts only git smart HTTP paths', () => {
      expect(
        gitRequest('GET', '/github.com/jane_acme/repo.git/info/refs', {
          service: 'git-upload-pack',
        }),
      ).toMatchObject({ fullName: 'jane_acme/repo', kind: 'refs' });
      expect(
        gitRequest('POST', '/github.com/alice/app/git-receive-pack', {}),
      ).toMatchObject({ fullName: 'alice/app', service: 'git-receive-pack' });
      for (const [method, path, query] of [
        ['GET', '/github.com/alice/app.git/info/refs', { service: 'x' }],
        ['POST', '/github.com/alice/app.git/info/refs', {}],
        ['GET', '/github.com/alice/app.git/git-upload-pack', {}],
        [
          'GET',
          '/gitlab.com/alice/app.git/info/refs',
          { service: 'git-upload-pack' },
        ],
        ['POST', '/github.com/alice/../git-receive-pack', {}],
        ['POST', '/github.com/a/b/c/git-receive-pack', {}],
      ] as const) {
        expect(gitRequest(method, path, query)).toBeNull();
      }
    });
  });
});
