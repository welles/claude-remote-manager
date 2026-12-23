import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { MAX_FILE_ATTACHMENT_BYTES } from '@claude-remote-manager/shared-types';
import {
  postJson,
  rawRequest,
  startTestApp,
  type TestApp,
} from '../testing/test-app';
import { FILES_ONLY_TEXT } from '../sessions/sessions.service';
import { JPEG_HEAD, pngImage } from './testing/images';

/** POST with a binary body. */
function upload(
  port: number,
  body: Buffer,
  headers: Record<string, string>,
  path = '/api/attachments',
): Promise<{ status: number; body: string; connection?: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, method: 'POST', path, headers },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (data += chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: data,
            connection: response.headers.connection,
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** POST of pieces without a declared length that never ends by itself. */
function endlessUpload(
  port: number,
  piece: Buffer,
  count: number,
): Promise<{ status: number; connection?: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/attachments',
        headers: { 'content-type': 'application/octet-stream' },
      },
      (response) => {
        resolve({
          status: response.statusCode ?? 0,
          connection: response.headers.connection,
        });
        request.destroy();
      },
    );
    request.on('error', reject);
    for (let index = 0; index < count; index++) {
      request.write(piece);
    }
  });
}

describe('AttachmentsController', () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await startTestApp();
  });
  afterAll(() => app.close());

  it('takes images and serves them so they cannot run as pages', async () => {
    const image = pngImage();
    const created = await upload(app.port, image, {
      'content-type': 'image/png',
      'x-file-name': encodeURIComponent('Screenshot 1.png'),
    });
    expect(created.status).toBe(201);
    const attachment = JSON.parse(created.body) as { id: string; name: string };
    expect(attachment.name).toBe('Screenshot 1.png');

    const served = await rawRequest(
      app.port,
      'GET',
      `/api/attachments/${attachment.id}`,
    );
    expect(served.status).toBe(200);
    expect(served.headers).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition': 'inline',
    });
    expect(
      (await rawRequest(app.port, 'GET', '/api/attachments/unknown')).status,
    ).toBe(404);
  });

  it('takes files of any type and serves them as downloads', async () => {
    const created = await upload(app.port, Buffer.from('<html>hi</html>'), {
      'content-type': 'application/octet-stream',
      'x-media-type': 'text/html',
      'x-file-name': encodeURIComponent('Übersicht.html'),
    });
    expect(created.status).toBe(201);
    const attachment = JSON.parse(created.body) as { id: string };
    expect(attachment).toMatchObject({
      name: 'Übersicht.html',
      mediaType: 'text/html',
      kind: 'file',
    });
    const served = await rawRequest(
      app.port,
      'GET',
      `/api/attachments/${attachment.id}`,
    );
    expect(served.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition': `attachment; filename="_bersicht.html"; filename*=UTF-8''${encodeURIComponent('Übersicht.html')}`,
    });
  });

  it('keeps no file type it cannot trust', async () => {
    for (const type of ['text/html"><script>', 'x', '']) {
      const created = await upload(app.port, Buffer.from('x'), {
        'content-type': 'application/octet-stream',
        ...(type ? { 'x-media-type': type } : {}),
      });
      expect(JSON.parse(created.body)).toMatchObject({
        mediaType: 'application/octet-stream',
        kind: 'file',
      });
    }
  });

  it('refuses other body types and large bodies', async () => {
    // Types a cross-site form could send: refused by the request guard.
    expect(
      (
        await upload(app.port, Buffer.from('hi'), {
          'content-type': 'text/plain',
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await upload(app.port, Buffer.from('<svg/>'), {
          'content-type': 'image/svg+xml',
        })
      ).status,
    ).toBe(415);
    // Declared PNG, actually JPEG: its content decides.
    expect(
      JSON.parse(
        (await upload(app.port, JPEG_HEAD, { 'content-type': 'image/png' }))
          .body,
      ),
    ).toMatchObject({ mediaType: 'image/jpeg', kind: 'image' });
    expect(
      (
        await upload(app.port, Buffer.alloc(MAX_FILE_ATTACHMENT_BYTES + 1), {
          'content-type': 'application/octet-stream',
        })
      ).status,
    ).toBe(413);
    // Without a declared length: counted while it arrives, and answered
    // although the client has not finished.
    const piece = Buffer.alloc(1_000_000);
    expect(
      await endlessUpload(
        app.port,
        piece,
        MAX_FILE_ATTACHMENT_BYTES / piece.length + 1,
      ),
    ).toMatchObject({ status: 413, connection: 'close' });
    // Image bodies are accepted on this route only.
    expect(
      (
        await upload(
          app.port,
          pngImage(),
          { 'content-type': 'image/png' },
          '/api/sessions',
        )
      ).status,
    ).toBe(415);
    // A foreign page cannot upload.
    expect(
      (
        await upload(app.port, pngImage(), {
          'content-type': 'image/png',
          origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
  });

  it('sends a new session’s first message with its images', async () => {
    const created = await upload(app.port, pngImage(), {
      'content-type': 'image/png',
    });
    const { id } = JSON.parse(created.body) as { id: string };
    const response = await postJson(app.port, '/api/sessions', {
      prompt: '',
      attachmentIds: [id],
      newProject: { name: 'images' },
    });
    expect(response.status).toBe(201);
    expect(response.json<{ title: string }>().title).toBe('Attachment');
    await new Promise<void>((resolve) => {
      const check = () =>
        app.runner.runs.length > 0 ? resolve() : setTimeout(check, 20);
      check();
    });
    expect(app.runner.runs[0].sent[0]).toMatchObject({
      text: '',
      images: [{ mediaType: 'image/png', data: pngImage().toString('base64') }],
    });
    // The upload belongs to that message now.
    const again = await postJson(app.port, '/api/sessions', {
      prompt: 'x',
      attachmentIds: [id],
      newProject: { name: 'images-2' },
    });
    expect(again.status).toBe(400);
  });

  it('gives a new session’s files to the engine as copies named in the note', async () => {
    const created = await upload(app.port, Buffer.from('a;b\n1;2\n'), {
      'content-type': 'application/octet-stream',
      'x-media-type': 'text/csv',
      'x-file-name': 'data.csv',
    });
    const { id } = JSON.parse(created.body) as { id: string };
    const response = await postJson(app.port, '/api/sessions', {
      prompt: '',
      attachmentIds: [id],
      newProject: { name: 'files' },
    });
    expect(response.status).toBe(201);
    const session = response.json<{ id: string }>().id;
    await new Promise<void>((resolve) => {
      const check = () =>
        app.runner.runs.some((run) => run.sent[0]?.files)
          ? resolve()
          : setTimeout(check, 20);
      check();
    });
    const run = app.runner.runs.find((candidate) => candidate.sent[0]?.files);
    const message = run?.sent[0];
    const copies = join(app.config.attachmentsDir, session);
    const path = join(copies, message?.id ?? '', 'data.csv');
    expect(message).toMatchObject({
      text: FILES_ONLY_TEXT,
      files: [{ path, name: 'data.csv', mediaType: 'text/csv', size: 8 }],
    });
    expect(message?.images).toBeUndefined();
    expect(message?.note?.text).toContain(
      `- The user attached a file to the message that follows.`,
    );
    expect(message?.note?.text).toContain(
      `  - ${JSON.stringify(path)} (text/csv, 8 B)`,
    );
    expect(readFileSync(path, 'utf8')).toBe('a;b\n1;2\n');
    expect(run?.options.additionalDirectories).toContain(copies);
  });
});
